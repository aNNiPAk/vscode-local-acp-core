/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IAgentConfigurationService } from './agentConfigurationService.js';
import { AgentHostWorkspaceTrustConfigKey, AgentHostAutoApprovePolicyRestrictedConfigKey, createSchema, platformRootSchema, platformSessionSchema, schemaProperty } from '../common/agentHostSchema.js';
import { isAgentHostWorkspaceTrusted } from '../common/agentHostWorkspaceTrust.js';
import { SessionConfigKey } from '../common/sessionConfigKeys.js';
import { IAgentPluginManager } from '../common/agentPluginManager.js';
import { IFileService } from '../../files/common/files.js';
import { INativeEnvironmentService } from '../../environment/common/environment.js';
import { parsePlugin } from '../../agentPlugins/common/pluginParsers.js';
import { isCustomizationEnabled } from '../common/customizationEnablement.js';
import { withCustomizationSourceUri } from '../common/meta/agentCustomizationMeta.js';
import { IAgentHostCustomizationEnablementService } from './agentHostCustomizationEnablementService.js';
import { resolveCustomizationEnablement, isCustomizationSdkEligible } from './shared/customizationEnablementGate.js';
import { type Customization, CustomizationType } from '../common/state/protocol/state.js';
import { getReasoningEffortLabel } from '../common/reasoningEffort.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { observableValue } from '../../../base/common/observable.js';
import { extUriBiasedIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { IInstantiationService } from '../../instantiation/common/instantiation.js';
import { AgentPermissionKind, type IAgentResolveChatConfigParams, type AgentSignal, type IActiveClient, type IAgent, type IAgentChats, type IAgentChatContext, type IAgentModelInfo, resolveAgentChatContext } from '../common/agent.js';
import { ISessionDataService } from '../common/sessionDataService.js';
import { ActionType, type ChatAction } from '../common/state/sessionActions.js';
import { ToolCallContributorKind, type ModelSelection, type MessageAttachment, type ToolCallContributor, type ToolDefinition } from '../common/state/protocol/state.js';
import { createErrorResponsePart, ResponsePartKind, ToolCallStatus, ToolCallConfirmationReason, type ToolCallResult, type ToolResultFileEditContent, type Turn } from '../common/state/sessionState.js';
import { IAgentHostFileEditCoordinator } from './agentHostFileEditCoordinator.js';
import { type AgentHostStateManager, IAgentHostStateManager } from './agentHostStateManager.js';
import { PiRpcProcess, type PiRpcRecord } from './piRpcProcess.js';
import { resolvePiPromptContext } from './piPromptContext.js';
import { FileEditTracker } from './shared/fileEditTracker.js';

export const PI_AGENT_PROVIDER = 'pi';
const historyKey = 'pi.history.v1';
const editStart = 'vscode-pi-edit-start-v1';
const handshake = 'vscode-pi-edit-handshake-v2';
const clientToolHandshake = 'vscode-agent-host-tool-call-v1';

export interface PiAgentOptions {
	readonly workspace?: URI;
	readonly executable: string;
	readonly entryPoint?: string;
	readonly extension: string;
	readonly sessionDirectory: string;

}

interface PiModel {
	readonly provider: string;
	readonly id: string;
	readonly name: string;
	readonly contextWindow: number;
	readonly maxTokens?: number;
	readonly reasoning?: boolean;
	readonly thinkingLevelMap?: Record<string, string | null>;
}

const selectionKey = 'pi.model.v1';

interface PiTurn {
	rpc: PiRpcProcess;
	aborted: boolean;
	abortTimer?: ReturnType<typeof setTimeout>;
}

interface PiEdit {
	readonly filePath: string;
	readonly input: object;
	readonly name: string;
}

interface PiHostTool {
	readonly piName: string;
	readonly clientId: string;
	readonly definition: ToolDefinition;
}

class PiActiveClientHandle implements IActiveClient {
	private _tools: readonly ToolDefinition[] = [];
	private _customizations: IActiveClient['customizations'] = [];
	constructor(readonly clientId: string, readonly displayName: string | undefined) { }
	get tools(): readonly ToolDefinition[] { return this._tools; }
	set tools(value: readonly ToolDefinition[]) { this._tools = value; }
	get customizations(): IActiveClient['customizations'] { return this._customizations; }
	set customizations(value: IActiveClient['customizations']) { this._customizations = value; }
}

interface PiPendingClientToolCall {
	readonly chatKey: string;
	readonly rpc: PiRpcProcess;
	readonly requestId: string;
	timer: ReturnType<typeof setTimeout>;
}

/** Pi CLI provider for trusted local folders. */
export class PiAgent extends Disposable implements IAgent {
	readonly id = PI_AGENT_PROVIDER;
	readonly agentHostCapabilities = { workspaceConversion: false } as const;
	private readonly _progress = this._register(new Emitter<AgentSignal>());
	readonly onDidChatProgress = this._progress.event;
	readonly onDidMaterializeChat = Event.None;
	readonly onDidChangeChatData = Event.None;
	readonly onDidSpawnChat = Event.None;
	readonly onDidDiscoverChats = Event.None;
	readonly models = observableValue<readonly IAgentModelInfo[]>(this, []);
	private readonly _turns = new Map<string, PiTurn>();
	private readonly _activeClients = new Map<string, Map<string, PiActiveClientHandle>>();
	private readonly _pendingClientToolCalls = new Map<string, PiPendingClientToolCall>();
	private readonly _expectedClientToolCalls = new Set<string>();
	private readonly _completedClientToolCalls = new Map<string, ToolCallResult>();
	private readonly _selections = new Map<string, ModelSelection>();
	private readonly _ready: Promise<void>;
	private _default?: ModelSelection;
	private _catalog?: PiRpcProcess;

	private _cliArgs(args: string[]): string[] {
		return this._options.entryPoint ? [this._options.entryPoint, ...args] : args;
	}

	constructor(
		private readonly _options: PiAgentOptions,
		@IAgentPluginManager private readonly _pluginManager: IAgentPluginManager,
		@IFileService private readonly _files: IFileService,
		@INativeEnvironmentService private readonly _environment: INativeEnvironmentService,
		@IAgentHostCustomizationEnablementService private readonly _enablement: IAgentHostCustomizationEnablementService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@IAgentHostFileEditCoordinator coordinator: IAgentHostFileEditCoordinator,
		@ISessionDataService private readonly _sessionData: ISessionDataService,
		@IAgentHostStateManager private readonly _state: AgentHostStateManager,
		@IAgentConfigurationService private readonly _config: IAgentConfigurationService,
	) {
		super();
		this._register(coordinator.registerCoordinatedProvider(this.id));
		this._ready = this._loadModel().catch(() => { /* An unavailable model leaves the picker empty. */ });
	}

	getDescriptor() {
		return { provider: this.id, displayName: 'Pi', description: 'Local Pi CLI over RPC' };
	}

	private async _loadModel(): Promise<void> {
		const child = this._catalog = new PiRpcProcess(this._options.executable,
			this._cliArgs(['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-mcp', '--no-tools']), this._environment.userHome.fsPath, () => { });
		try {
			const state = await child.request('get_state') as { model?: PiModel; thinkingLevel?: string };
			const result = await child.request('get_available_models') as { models: PiModel[] };
			const current = state.model && state.model.provider + '/' + state.model.id;
			const catalog: IAgentModelInfo[] = [];
			for (const model of result.models) {
				const id = model.provider + '/' + model.id;
				// Pi getSupportedThinkingLevels: null disables, extended levels require explicit support.
				const levels = model.reasoning ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].filter(level => {
					const value = model.thinkingLevelMap?.[level];
					return value !== null && (value !== undefined || (level !== 'xhigh' && level !== 'max'));
				}) : [];
				const preferred = [id === current ? state.thinkingLevel : undefined, 'medium', 'high', ...levels].find(level => level && levels.includes(level));
				catalog.push({
					provider: this.id, id, name: model.provider + ' · ' + (model.name || model.id),
					maxContextWindow: model.contextWindow, maxOutputTokens: model.maxTokens, supportsVision: false,
					configSchema: levels.length ? { type: 'object', properties: { thinkingLevel: {
						type: 'string', title: 'Reasoning', enum: levels, enumLabels: levels.map(getReasoningEffortLabel), default: preferred,
					} } } : undefined,
				});
			}
			const initial = catalog.find(entry => entry.id === current);
			if (initial) {
				this._default = { id: initial.id };
				catalog.splice(catalog.indexOf(initial), 1);
				catalog.unshift(initial);
			}
			this.models.set(catalog, undefined);
		} finally {
			this._catalog = undefined;
			await child.dispose();
		}
	}

	private async _restoreSelection(resource: URI): Promise<ModelSelection | undefined> {
		const key = resource.toString();
		const existing = this._selections.get(key);
		if (existing) {
			return existing;
		}
		const ref = this._sessionData.openDatabase(resource);
		try {
			const raw = await ref.object.getMetadata(selectionKey);
			if (raw && !this._selections.has(key)) {
				const saved = JSON.parse(raw) as ModelSelection;
				this._selections.set(key, saved);
			}
			return this._selections.get(key);
		} finally {
			ref.dispose();
		}
	}

	private async _selection(resource: URI, requested?: ModelSelection): Promise<ModelSelection> {
		await this._ready;
		const key = resource.toString();
		const ref = this._sessionData.openDatabase(resource);
		try {
			const choice = requested ?? await this._restoreSelection(resource) ?? this._default;
			const model = this.models.get().find(entry => entry.id === choice?.id);
			if (!model) {
				throw new Error('Select an available Pi model before sending this message.');
			}
			const schema = model.configSchema?.properties.thinkingLevel;
			const level = choice?.config?.thinkingLevel ?? schema?.default;
			if (level !== undefined && (typeof level !== 'string' || !schema?.enum?.includes(level))) {
				throw new Error('Select a supported reasoning level for ' + model.name);
			}
			const selection: ModelSelection = { id: model.id, ...(level ? { config: { thinkingLevel: level } } : {}) };
			if (requested || !this._selections.has(key)) {
				await ref.object.setMetadata(selectionKey, JSON.stringify(selection));
				this._selections.set(key, selection);
			}
			return selection;
		} finally {
			ref.dispose();
		}
	}

	readonly chats: IAgentChats = {
		createChat: async (chat, context, options) => {
			const root = options?.workingDirectories?.[0] ?? resolveAgentChatContext(context, chat).launchWorkingDirectories?.[0] ?? this._options.workspace;
			if (!root || options?.workingDirectories && options.workingDirectories.length > 1) {
				throw new Error('Pi requires one local workspace folder.');
			}
			this._checkRoot(root);
			const ref = this._sessionData.openDatabase(resolveAgentChatContext(context, chat).resource);
			try { await ref.object.setMetadata('pi.root.v1', root.toString()); } finally { ref.dispose(); }
			if (options?.model) {
				await this._selection(resolveAgentChatContext(context, chat).resource, options.model);
			}
			return { resolvedWorkingDirectory: root, providerData: 'pi-rpc-v1' };
		},
		disposeChat: async chat => this._abort(chat),
		releaseChat: async (chat, context) => {
			await this._abort(chat);
			this._selections.delete(resolveAgentChatContext(context, chat).resource.toString());
		},
		sendMessage: async (chat, prompt, roots, attachments, turnId, _sender, clientOrContext, context) => {
			const operation = context ?? (typeof clientOrContext === 'string' ? undefined : clientOrContext);
			const root = URI.isUri(roots) ? roots : roots?.[0];
			if (!operation || !turnId || !root || (!URI.isUri(roots) && roots?.length !== 1)) {
				throw new Error('Pi requires one local workspace folder.');
			}
			const resolved = resolveAgentChatContext(operation, chat);
			this._checkRoot(root);
			const originalRoot = await this._root(resolved.resource);
			if (!originalRoot || !extUriBiasedIgnorePathCase.isEqual(root, originalRoot)) {
				throw new Error('Pi workspace changed. Start a new chat.');
			}
			const originalPrompt = resolved.originalMessageText ?? prompt;
			const resolvedPrompt = await resolvePiPromptContext(originalPrompt, attachments as readonly MessageAttachment[] | undefined);
			await this._run(chat, resolved, turnId, resolvedPrompt, root);
		},
		abort: async chat => this._abort(chat),
		getModel: (chat, context) => this._selections.get(resolveAgentChatContext(context, chat).resource.toString()),
		changeModel: async (chat, model, context) => {
			await this._selection(resolveAgentChatContext(context, chat).resource, model);
		},
		changeAgent: async () => { },
		getMessages: async (chat, context) => this._readTurns(resolveAgentChatContext(context, chat).resource),
	};

	private _checkRoot(root: URI): void {
		if (root.scheme !== 'file' || root.authority || (this._options.workspace && !extUriBiasedIgnorePathCase.isEqual(root, this._options.workspace))
			|| !isAgentHostWorkspaceTrusted(root, this._config.getRootValue(platformRootSchema, AgentHostWorkspaceTrustConfigKey))) {
			throw new Error('Pi requires a trusted local workspace. Check Manage Workspace Trust.');
		}
	}

	private async _root(resource: URI): Promise<URI | undefined> {
		const ref = this._sessionData.openDatabase(resource);
		try {
			const stored = await ref.object.getMetadata('pi.root.v1');
			return stored ? URI.parse(stored) : this._options.workspace;
		} finally { ref.dispose(); }
	}

	private async _run(chat: URI, context: IAgentChatContext, turnId: string, prompt: string, root: URI): Promise<void> {
		const key = chat.toString();
		if (!isAbsolute(this._options.sessionDirectory) || this._turns.has(key)) {
			throw new Error('Pi requires a dedicated session directory and one writer per chat');
		}
		const selection = await this._selection(context.resource);
		const split = selection.id.indexOf('/');
		const provider = selection.id.slice(0, split);
		const model = selection.id.slice(split + 1);
		const level = selection.config?.thinkingLevel;
		const { paths } = await this._skills(chat, context.owner.get(), root);
		await mkdir(this._options.sessionDirectory, { recursive: true });
		if (this._turns.has(key)) {
			throw new Error('Pi chat is already running');
		}
		const hash = createHash('sha256').update(key).digest('hex');
		const sessionId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
		const ask = () => this._config.getChatConfigValues({ session: context.owner.get().toString(), chat: key })?.piMode === 'ask';
		const hostTools = ask() ? [] : this._collectHostTools(chat);
		const hostToolsByPiName = new Map(hostTools.map(tool => [tool.piName, tool]));
		const hostToolsPath = join(this._options.sessionDirectory, `vscode-tools-${sessionId}-${randomUUID()}.json`);
		if (hostTools.length) {
			await writeFile(hostToolsPath, JSON.stringify({ tools: hostTools.map(tool => ({
				piName: tool.piName,
				clientId: tool.clientId,
				name: tool.definition.name,
				title: tool.definition.title,
				description: tool.definition.description,
				inputSchema: tool.definition.inputSchema,
			})) }), { encoding: 'utf8', flag: 'wx' });
		}
		if (this._turns.has(key)) {
			if (hostTools.length) {
				await unlink(hostToolsPath).catch(() => undefined);
			}
			throw new Error('Pi chat is already running');
		}
		const tracker = this._instantiationService.createInstance(FileEditTracker, { storage: context.resource, chat },
			() => context.owner.get().toString(), this.id, { toUri: URI.file, toFileServiceUri: URI.file });
		const edits = new Map<string, PiEdit>();
		const tools = new Map<string, string>();
		const inputs = new Map<string, string>();
		const toolPaths = new Map<string, string>();
		const parts = new Set<string>();
		let messageIndex = 0;
		let modelError = false;
		const start = Date.now();
		const emit = (action: ChatAction) => this._progress.fire({ kind: 'action', resource: chat, action });
		let settle: () => void;
		let fail: (error: Error) => void;
		const finished = new Promise<void>((resolve, reject) => { settle = resolve; fail = reject; });
		void finished.catch(() => { /* The rejection is rethrown at the awaited turn boundary. */ });
		let queue = Promise.resolve();
		const clients = [...(this._activeClients.get(key)?.values() ?? [])];
		const fileTools = ['read', 'edit', 'write'].filter(name => (name === 'read' || !ask()) && clients.length > 0 && clients.every(client => client.tools.some(tool => tool.name === 'pi-builtin:' + name)));
		const enabled = [...fileTools, ...hostTools.map(tool => tool.piName)];
		const args = [
			'--mode', 'rpc', '--session-dir', this._options.sessionDirectory, '--session-id', sessionId,
			'--provider', provider, '--model', model, ...(typeof level === 'string' ? ['--thinking', level] : []),
			'--no-extensions', '--no-mcp', ...(enabled.length ? ['--tools', enabled.join(',')] : ['--no-tools']), '--extension', this._options.extension,
		];
		for (const path of paths) {
			args.push('--skill', path);
		}
		if (hostTools.length) {
			args.push('--extension', join(dirname(this._options.extension), 'piHostToolsExtension.mjs'));
		}
		const rpc = new PiRpcProcess(this._options.executable, this._cliArgs(args), root.fsPath, event => {
			const expires = Date.now() + 100000;
			queue = queue.then(() => onEvent(event, expires)).catch(error => {
				fail(error instanceof Error ? error : new Error('Pi event processing failed'));
				rpc.stop();
			});
		}, { VSCODE_PI_CLIENT_TOOLS_FILE: hostTools.length ? hostToolsPath : '', VSCODE_PI_SKILL_FILES: JSON.stringify(paths) });
		const running: PiTurn = { rpc, aborted: false };
		this._turns.set(key, running);
		void rpc.closed.then(() => fail(new Error('Pi exited before its turn completed')));
		const deadline = setTimeout(() => rpc.stop(new Error('Pi turn exceeded its PoC deadline')), 180000);

		const finishEdit = async (id: string): Promise<ToolResultFileEditContent | undefined> => {
			const edit = edits.get(id);
			if (!edit) {
				return undefined;
			}
			edits.delete(id);
			try {
				await tracker.completeEdit(edit.filePath, edit.input);
			} catch (error) {
				await tracker.takeCompletedEdit(turnId, id, edit.filePath, edit.name, edit.input, selection.id, false, undefined, key);
				throw error;
			}
			return tracker.takeCompletedEdit(turnId, id, edit.filePath, edit.name, edit.input, selection.id, false, undefined, key);
		};
		const onEvent = async (event: PiRpcRecord, expires: number): Promise<void> => {
			if (event.type === 'extension_ui_request') {
				if (typeof event.id !== 'string') {
					return;
				}
				if (event.method === 'input' && event.title === clientToolHandshake && typeof event.placeholder === 'string') {
					let result: string;
					try {
						const request = JSON.parse(event.placeholder) as { toolCallId: string; toolName: string; input: unknown };
						const tool = hostToolsByPiName.get(tools.get(request.toolCallId) ?? '');
						if (!tool || tool.definition.name !== request.toolName || !this._expectedClientToolCalls.has(this._clientToolCallKey(key, request.toolCallId))) {
							throw new Error('VS Code client tool request did not match an active tool call');
						}
						const callKey = this._clientToolCallKey(key, request.toolCallId);
						const completed = this._completedClientToolCalls.get(callKey);
						if (completed) {
							this._completedClientToolCalls.delete(callKey);
							this._expectedClientToolCalls.delete(callKey);
							rpc.send({ type: 'extension_ui_response', id: event.id, value: JSON.stringify(completed) });
							return;
						}
						const pending: PiPendingClientToolCall = {
							chatKey: key,
							rpc,
							requestId: event.id,
							timer: setTimeout(() => {
								this._pendingClientToolCalls.delete(callKey);
								this._expectedClientToolCalls.delete(callKey);
								rpc.send({ type: 'extension_ui_response', id: event.id, value: JSON.stringify({ success: false, pastTenseMessage: `${tool.definition.name} timed out in VS Code`, error: { message: 'VS Code did not complete the client tool before the timeout' } }) });
							}, 175000),
						};
						this._pendingClientToolCalls.set(callKey, pending);
						return;
					} catch (error) {
						result = JSON.stringify({ success: false, pastTenseMessage: 'VS Code tool call rejected', error: { message: error instanceof Error ? error.message : 'Invalid client tool request' } });
					}
					rpc.send({ type: 'extension_ui_response', id: event.id, value: result });
					return;
				}
				if (event.method !== 'confirm') {
					return;
				}
				let allowed = false;
				try {
					if (event.title === editStart && typeof event.message === 'string') {
						const input = JSON.parse(event.message) as { toolCallId: string; toolName: string; path: string };
						const filePath = resolve(root.fsPath, input.path);
						const relativePath = relative(root.fsPath, filePath);
						const insideWorkspace = relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
						if (!running.aborted && edits.size === 0 && tools.get(input.toolCallId) === input.toolName
							&& toolPaths.get(input.toolCallId) === filePath
							&& fileTools.includes(input.toolName) && (insideWorkspace || (input.toolName === 'read' && paths.includes(filePath)))) {
							const args = inputs.get(input.toolCallId);
							if (!args || (ask() && input.toolName !== 'read')) { return; }
							this._checkRoot(root);
							inputs.delete(input.toolCallId);
							if (!await this._approve(chat, input.toolCallId, input.toolName, filePath, args)
								|| running.aborted || Date.now() >= expires || (ask() && input.toolName !== 'read')) { return; }
							this._checkRoot(root);
							let ordinaryFile = false;
							try {
								const stat = await lstat(filePath);
								ordinaryFile = stat.isFile() && !stat.isSymbolicLink() && (input.toolName === 'read' || stat.nlink === 1) && extUriBiasedIgnorePathCase.isEqual(URI.file(await realpath(filePath)), URI.file(filePath));
							} catch (error) {
								if (input.toolName !== 'write' || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
									throw error;
								}
								const parent = dirname(filePath);
								const parentStat = await lstat(parent);
								ordinaryFile = parentStat.isDirectory() && !parentStat.isSymbolicLink()
									&& extUriBiasedIgnorePathCase.isEqual(URI.file(await realpath(parent)), URI.file(parent));
							}
							if (ordinaryFile && input.toolName === 'read') {
								allowed = !running.aborted && Date.now() < expires;
							} else if (ordinaryFile) {
								await tracker.trackEditStart(filePath, undefined, input);
								edits.set(input.toolCallId, { filePath, input, name: input.toolName });
								allowed = !running.aborted && Date.now() < expires;
								if (!allowed) {
									await finishEdit(input.toolCallId);
								}
							}
						}
					}
				} finally {
					rpc.send({ type: 'extension_ui_response', id: event.id, confirmed: allowed });
				}
				return;
			}
			if (event.type === 'message_start') {
				messageIndex++;
			}
			if (event.type === 'message_update' && !running.aborted) {
				const update = event.assistantMessageEvent as { type?: string; contentIndex?: number; delta?: string } | undefined;
				if (update?.delta && (update.type === 'text_delta' || update.type === 'thinking_delta')) {
					const partId = `${turnId}-pi-${messageIndex}-${update.contentIndex}`;
					if (!parts.has(partId)) {
						parts.add(partId);
						emit({ type: ActionType.ChatResponsePart, turnId, part: { kind: update.type === 'text_delta' ? ResponsePartKind.Markdown : ResponsePartKind.Reasoning, id: partId, content: update.delta } });
					} else {
						emit({ type: update.type === 'text_delta' ? ActionType.ChatDelta : ActionType.ChatReasoning, turnId, partId, content: update.delta });
					}
				}
			}
			if (event.type === 'tool_execution_start' && typeof event.toolCallId === 'string' && typeof event.toolName === 'string') {
				const { toolCallId, toolName } = event;
				tools.set(toolCallId, toolName);
				const toolArgs = event.args as { path?: unknown } | undefined;
				if (fileTools.includes(toolName) && typeof toolArgs?.path === 'string') {
					inputs.set(toolCallId, JSON.stringify(event.args));
					toolPaths.set(toolCallId, resolve(root.fsPath, toolArgs.path));
				}
				const hostTool = hostToolsByPiName.get(toolName);
				const contributor: ToolCallContributor | undefined = hostTool ? { kind: ToolCallContributorKind.Client, clientId: hostTool.clientId } : undefined;
				if (hostTool) {
					this._expectedClientToolCalls.add(this._clientToolCallKey(key, toolCallId));
				}
				emit({ type: ActionType.ChatToolCallStart, turnId, toolCallId, toolName: hostTool?.definition.name ?? toolName, displayName: hostTool?.definition.title || hostTool?.definition.name || `Pi ${toolName}`, ...(hostTool?.definition.description ? { intention: hostTool.definition.description } : {}), ...(contributor ? { contributor } : {}) });
				if (inputs.has(toolCallId)) { return; }
				emit({ type: ActionType.ChatToolCallReady, turnId, toolCallId, invocationMessage: hostTool ? `Running ${hostTool.definition.title || hostTool.definition.name}` : `Running ${toolName}`, toolInput: JSON.stringify(event.args), confirmed: ToolCallConfirmationReason.NotNeeded, ...(contributor ? { contributor } : {}) });
			}
			if (event.type === 'tool_execution_end' && typeof event.toolCallId === 'string' && tools.has(event.toolCallId)) {
				const clientTool = hostToolsByPiName.has(tools.get(event.toolCallId)!);
				tools.delete(event.toolCallId);
				if (clientTool && !this._expectedClientToolCalls.has(this._clientToolCallKey(key, event.toolCallId)) && event.isError !== true) {
					return;
				}
				if (inputs.delete(event.toolCallId)) {
					emit({ type: ActionType.ChatToolCallReady, turnId, toolCallId: event.toolCallId, invocationMessage: 'Blocked by Pi', confirmed: ToolCallConfirmationReason.NotNeeded });
				}
				toolPaths.delete(event.toolCallId);
				const edit = await finishEdit(event.toolCallId);
				const success = event.isError !== true;
				emit({ type: ActionType.ChatToolCallComplete, turnId, toolCallId: event.toolCallId, result: { success, pastTenseMessage: success ? `Ran ${String(event.toolName)}` : `Pi ${String(event.toolName)} failed`, content: edit ? [edit] : [] } });
			}
			if (event.type === 'message_end') {
				modelError = (event.message as { stopReason?: string } | undefined)?.stopReason === 'error';
			}
			if (event.type === 'agent_end' && event.willRetry !== true) {
				settle();
			}
		};

		try {
			const commands = await rpc.request('get_commands') as { commands?: { name: string }[] };
			if (!commands.commands?.some(command => command.name === handshake)) {
				throw new Error('Pi did not load the VS Code edit handshake');
			}
			const actual = await rpc.request('get_state') as { model?: PiModel; thinkingLevel?: string };
			if (actual.model?.provider !== provider || actual.model.id !== model || (level !== undefined && actual.thinkingLevel !== level)) {
				throw new Error('Pi did not apply the selected model or reasoning level. No prompt was sent.');
			}
			this._checkRoot(root);
			const reply = await rpc.request('prompt', { message: prompt }) as { disposition?: string };
			if (reply.disposition === 'started') {
				await finished;
			}
		} catch (error) {
			rpc.stop();
			if (!running.aborted) {
				const message = error instanceof Error ? error.message : 'Pi RPC failed';
				emit({ type: ActionType.ChatError, turnId, duration: Date.now() - start, part: createErrorResponsePart({ errorType: 'pi-rpc', message }) });
			}
		} finally {
			const completed = !running.aborted && ![...this._approvals.values()].some(p => p.chat === key);
			running.aborted = true;
			this._cancelApprovals(key);
			clearTimeout(deadline);
			clearTimeout(running.abortTimer);
			await rpc.dispose();
			await queue;
			try {
				for (const id of edits.keys()) {
					const edit = await finishEdit(id);
					if (edit) {
						emit({ type: ActionType.ChatToolCallComplete, turnId, toolCallId: id, result: { success: false, pastTenseMessage: 'Pi edit was interrupted', content: [edit] } });
					}
				}
				if (completed && this._state.getActiveTurnId(key) === turnId) {
					emit(modelError
						? { type: ActionType.ChatError, turnId, duration: Date.now() - start, part: createErrorResponsePart({ errorType: 'pi-model', message: 'Pi reported a model error' }) }
						: { type: ActionType.ChatTurnComplete, turnId, duration: Date.now() - start });
				}
				await this._saveTurns(chat, context.resource);
			} finally {
				this._clearClientToolCalls(key);
				tracker.dispose();
				this._turns.delete(key);
				if (hostTools.length) {
					await unlink(hostToolsPath).catch(() => undefined);
				}
			}
		}
	}

	private async _abort(chat: URI): Promise<void> {
		const running = this._turns.get(chat.toString());
		if (running && !running.aborted) {
			running.aborted = true;
			this._cancelApprovals(chat.toString());
			running.abortTimer = setTimeout(() => running.rpc.stop(), 6000);
			await running.rpc.request('abort', {}, 4000).catch(() => running.rpc.stop());
		}
	}

	private async _readTurns(storage: URI): Promise<Turn[]> {
		const ref = this._sessionData.openDatabase(storage);
		try {
			const raw = await ref.object.getMetadata(historyKey);
			return raw ? JSON.parse(raw) as Turn[] : [];
		} finally {
			ref.dispose();
		}
	}

	private async _saveTurns(chat: URI, storage: URI): Promise<void> {
		const turns = this._state.getChatState(chat.toString())?.turns;
		if (!turns?.length) {
			return;
		}
		const ref = this._sessionData.openDatabase(storage);
		try {
			await ref.object.setMetadata(historyKey, JSON.stringify(turns));
		} finally {
			ref.dispose();
		}
	}

	async getChatMetadata(chat: URI, context: URI | IAgentChatContext) {
		const turns = await this._readTurns(resolveAgentChatContext(context, chat).resource);
		if (!turns.length) {
			return undefined;
		}
		const workspace = await this._root(resolveAgentChatContext(context, chat).resource);
		if (!workspace) { return undefined; }
		const startTime = Date.parse(turns[0].startedAt ?? '') || Date.now();
		return { chat, startTime, modifiedTime: Date.parse(turns.at(-1)?.startedAt ?? '') || startTime, workingDirectories: [workspace], model: await this._restoreSelection(resolveAgentChatContext(context, chat).resource) };
	}

	async materializeChat(): Promise<void> { }
	async setWorkingDirectory(): Promise<void> { throw new Error('Pi chats cannot move to another workspace'); }
	getOrCreateActiveClient(chat: URI, _context: URI | IAgentChatContext, client: { clientId: string; displayName?: string }): IActiveClient {
		let clients = this._activeClients.get(chat.toString());
		if (!clients) {
			clients = new Map();
			this._activeClients.set(chat.toString(), clients);
		}
		let handle = clients.get(client.clientId);
		if (!handle) {
			handle = new PiActiveClientHandle(client.clientId, client.displayName);
			clients.set(client.clientId, handle);
		}
		return handle;
	}
	removeActiveClient(chat: URI, _context: URI | IAgentChatContext, clientId: string): void {
		const clients = this._activeClients.get(chat.toString());
		clients?.delete(clientId);
		if (!clients?.size) {
			this._activeClients.delete(chat.toString());
		}
	}
	onClientToolCallComplete(chat: URI, toolCallId: string, result: ToolCallResult): void {
		const callKey = this._clientToolCallKey(chat.toString(), toolCallId);
		if (!this._expectedClientToolCalls.has(callKey)) {
			return;
		}
		const pending = this._pendingClientToolCalls.get(callKey);
		if (!pending) {
			this._completedClientToolCalls.set(callKey, result);
			return;
		}
		clearTimeout(pending.timer);
		this._pendingClientToolCalls.delete(callKey);
		this._expectedClientToolCalls.delete(callKey);
		pending.rpc.send({ type: 'extension_ui_response', id: pending.requestId, value: JSON.stringify(result) });
	}
	private readonly _approvals = new Map<string, { chat: string; resolve: (value: boolean) => void }>();

	respondToPermissionRequest(id: string, approved: boolean): void {
		this._approvals.get(id)?.resolve(approved);
	}

	private _cancelApprovals(chat: string): void {
		for (const pending of this._approvals.values()) {
			if (pending.chat === chat) { pending.resolve(false); }
		}
	}

	private _approve(chat: URI, id: string, name: string, path: string, input: string): Promise<boolean> {
		if (this._approvals.has(id)) { return Promise.resolve(false); }
		return new Promise<boolean>(resolve => {
			const finish = (approved: boolean) => {
				clearTimeout(timer);
				this._approvals.delete(id);
				resolve(approved);
			};
			const timer = setTimeout(() => finish(false), 90000);
			this._approvals.set(id, { chat: chat.toString(), resolve: finish });
			this._progress.fire({
				kind: 'pending_confirmation', chat, permissionPath: path,
				permissionKind: name === 'read' ? AgentPermissionKind.Read : AgentPermissionKind.Write,
				state: {
					status: ToolCallStatus.PendingConfirmation, toolCallId: id, toolName: name, displayName: 'Pi ' + name,
					confirmationTitle: 'Allow Pi to ' + name + ' ' + path + '?', invocationMessage: name + ' ' + path,
					toolInput: input,
				},
			});
		});
	}
	respondToUserInputRequest(): void { }
	async resolveChatConfig(params: IAgentResolveChatConfigParams) {
		const restricted = this._config.getRootValue(platformRootSchema, AgentHostAutoApprovePolicyRestrictedConfigKey);
		const levels = restricted ? ['default'] : ['default', 'autoApprove'];
		const schema = createSchema({
			piMode: schemaProperty<string>({ type: 'string', title: 'Pi mode', enum: ['agent', 'ask'], enumLabels: ['Agent', 'Ask (read only)'], default: 'agent', sessionMutable: true, chatMutable: true }),
			[SessionConfigKey.AutoApprove]: schemaProperty<string>({
				...platformSessionSchema.definition[SessionConfigKey.AutoApprove].protocol,
				type: 'string', enum: levels, enumLabels: ['Manual permissions', 'Allow all'].slice(0, levels.length),
				enumDescriptions: ['Use VS Code approval rules', 'Approve tools in this trusted workspace'].slice(0, levels.length),
			}),
			[SessionConfigKey.Permissions]: platformSessionSchema.definition[SessionConfigKey.Permissions],
			[SessionConfigKey.SensitiveEditLocations]: platformSessionSchema.definition[SessionConfigKey.SensitiveEditLocations],
		});
		return { schema: schema.toProtocol(), values: schema.validateOrDefault(params.config, { piMode: 'agent', [SessionConfigKey.AutoApprove]: 'default' }) };
	}
	getInheritedChatConfig(config: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
		const inherited: Record<string, unknown> = {};
		for (const key of ['piMode', SessionConfigKey.AutoApprove, SessionConfigKey.Permissions, SessionConfigKey.SensitiveEditLocations]) {
			if (config[key] !== undefined) { inherited[key] = config[key]; }
		}
		return Object.keys(inherited).length ? inherited : undefined;
	}
	async chatConfigCompletions() { return { items: [] }; }
	async getChatCustomizations(chat: URI, context: URI | IAgentChatContext) {
		const resolved = resolveAgentChatContext(context, chat);
		const workspace = await this._root(resolved.resource);
		if (!workspace) { return []; }
		this._checkRoot(workspace);
		return (await this._skills(chat, resolved.owner.get(), workspace)).plugins;
	}

	private async _skills(chat: URI, owner: URI, workspace: URI) {
		const plugins: Customization[] = [];
		const paths = new Set<string>();
		await this._enablement.initializeSession(owner.toString());
		for (const [clientId, client] of this._activeClients.get(chat.toString()) ?? []) {
			const inputs = client.customizations;
			if (!inputs.length) {
				continue;
			}
			const synced = await this._pluginManager.syncCustomizations(clientId, [...inputs]);
			for (const item of synced) {
				const root = item.pluginDir;
				const input = inputs.find(entry => entry.uri === item.customization.uri);
				if (!root || root.scheme !== 'file' || !input || client.customizations !== inputs) {
					continue;
				}
				const parsed = await parsePlugin(root, this._files, workspace, this._environment.userHome, root);
				if (!parsed.skills.length) {
					continue;
				}
				const source = URI.parse(input.uri);
				const children = parsed.skills.map(skill => withCustomizationSourceUri(skill.customization, root, source));
				const candidate = { ...item.customization, clientId, children };
				const resolution = resolveCustomizationEnablement(this._enablement, owner, [candidate], undefined, new Map([[input.uri, input]]));
				const plugin = resolution.customizations[0];
				plugins.push(plugin);
				if (plugin.type !== CustomizationType.Plugin || !isCustomizationEnabled(plugin) || !isCustomizationSdkEligible(resolution, plugin)) {
					continue;
				}
				for (const skill of parsed.skills) {
					if (!skill.disableModelInvocation && extUriBiasedIgnorePathCase.isEqualOrParent(skill.uri, root)) {
						paths.add(skill.uri.fsPath);
					}
				}
			}
		}
		return { paths: [...paths], plugins };
	}
	async listChatsToMigrate() { return []; }
	getProtectedResources() { return []; }
	async authenticate(): Promise<boolean> { return false; }
	async shutdown(): Promise<void> {
		this._catalog?.stop();
		for (const running of this._turns.values()) {
			running.rpc.stop();
		}
	}

	private _collectHostTools(chat: URI): PiHostTool[] {
		const tools = new Map<string, PiHostTool>();
		for (const [clientId, client] of this._activeClients.get(chat.toString()) ?? []) {
			for (const definition of client.tools) {
				if (definition.name.startsWith('pi-builtin:')) {
					continue;
				}
				const readableName = definition.name.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 36) || 'tool';
				const suffix = createHash('sha256').update(`${clientId}\0${definition.name}`).digest('hex').slice(0, 10);
				const piName = `vscode_${readableName}_${suffix}`;
				tools.set(piName, { piName, clientId, definition });
			}
		}
		return [...tools.values()];
	}

	private _clientToolCallKey(chatKey: string, toolCallId: string): string {
		return `${chatKey}\0${toolCallId}`;
	}

	private _clearClientToolCalls(chatKey: string): void {
		const prefix = `${chatKey}\0`;
		for (const [callKey, pending] of this._pendingClientToolCalls) {
			if (pending.chatKey === chatKey) {
				clearTimeout(pending.timer);
				this._pendingClientToolCalls.delete(callKey);
			}
		}
		for (const callKey of this._expectedClientToolCalls) {
			if (callKey.startsWith(prefix)) {
				this._expectedClientToolCalls.delete(callKey);
				this._completedClientToolCalls.delete(callKey);
			}
		}
	}
}
