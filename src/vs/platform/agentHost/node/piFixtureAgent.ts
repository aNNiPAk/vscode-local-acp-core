/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { timeout } from '../../../base/common/async.js';
import { CancellationTokenSource } from '../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { observableValue } from '../../../base/common/observable.js';
import { joinPath, extUriBiasedIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { IInstantiationService } from '../../instantiation/common/instantiation.js';
import { type AgentSignal, type IActiveClient, type IAgent, type IAgentChats, type IAgentChatContext, type IAgentModelInfo, resolveAgentChatContext } from '../common/agent.js';
import { ISessionDataService } from '../common/sessionDataService.js';
import { ActionType, type ChatAction } from '../common/state/sessionActions.js';
import { ResponsePartKind, ToolCallConfirmationReason, type Turn } from '../common/state/sessionState.js';
import { IAgentHostFileEditCoordinator } from './agentHostFileEditCoordinator.js';
import { type AgentHostStateManager, IAgentHostStateManager } from './agentHostStateManager.js';
import { FileEditTracker } from './shared/fileEditTracker.js';

const provider = 'pi-fixture';
const model = 'fixture';
const toolName = 'fixture_edit';
const historyKey = 'pi-fixture.history.v1';

/** Development-only provider for exercising native edit review in a disposable workspace. */
export class PiFixtureAgent extends Disposable implements IAgent {
	readonly id = provider;
	readonly agentHostCapabilities = { workspaceConversion: false } as const;
	private readonly _progress = this._register(new Emitter<AgentSignal>());
	readonly onDidChatProgress = this._progress.event;
	readonly onDidMaterializeChat = Event.None;
	readonly onDidChangeChatData = Event.None;
	readonly onDidSpawnChat = Event.None;
	readonly onDidDiscoverChats = Event.None;
	readonly models = observableValue<readonly IAgentModelInfo[]>(this, [{ provider, id: model, name: 'Pi Fixture Model', maxContextWindow: 8192, supportsVision: false }]);
	private readonly _running = new Map<string, CancellationTokenSource>();

	constructor(
		private readonly _workspace: URI,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@IAgentHostFileEditCoordinator coordinator: IAgentHostFileEditCoordinator,
		@ISessionDataService private readonly _sessionData: ISessionDataService,
		@IAgentHostStateManager private readonly _state: AgentHostStateManager,
	) {
		super();
		this._register(coordinator.registerCoordinatedProvider(provider));
	}

	getDescriptor() {
		return { provider, displayName: 'Pi Fixture', description: 'Deterministic local edit review test' };
	}

	readonly chats: IAgentChats = {
		createChat: async () => ({ resolvedWorkingDirectory: this._workspace, providerData: 'pi-fixture-v1' }),
		disposeChat: async chat => this._running.get(chat.toString())?.cancel(),
		releaseChat: async () => { },
		sendMessage: async (chat, prompt, roots, _attachments, turnId, _sender, clientOrContext, context) => {
			const operation = context ?? (typeof clientOrContext === 'string' ? undefined : clientOrContext);
			if (!operation || !turnId) {
				throw new Error('Pi Fixture requires host chat context and turn ID');
			}
			const root = URI.isUri(roots) ? roots : roots?.[0];
			if (!root || !extUriBiasedIgnorePathCase.isEqual(root, this._workspace)) {
				throw new Error('Open the configured Pi Fixture workspace first');
			}
			await this._run(chat, resolveAgentChatContext(operation, chat), turnId, prompt);
		},
		abort: async chat => this._running.get(chat.toString())?.cancel(),
		changeModel: async () => { },
		changeAgent: async () => { },
		getMessages: async (chat, context) => this._readTurns(resolveAgentChatContext(context, chat).resource),
	};

	private async _readTurns(storage: URI): Promise<Turn[]> {
		const ref = this._sessionData.openDatabase(storage);
		try {
			const raw = await ref.object.getMetadata(historyKey);
			return raw ? JSON.parse(raw) as Turn[] : [];
		} finally {
			ref.dispose();
		}
	}

	private async _saveTurns(chat: URI, storage: URI, turnId: string): Promise<void> {
		const turns = this._state.getChatState(chat.toString())?.turns;
		if (!turns?.some(turn => turn.id === turnId)) {
			return;
		}
		const ref = this._sessionData.openDatabase(storage);
		try {
			await ref.object.setMetadata(historyKey, JSON.stringify(turns));
		} finally {
			ref.dispose();
		}
	}

	private async _run(chat: URI, context: IAgentChatContext, turnId: string, prompt: string): Promise<void> {
		const key = chat.toString();
		const cancellation = new CancellationTokenSource();
		this._running.set(key, cancellation);
		const emit = (action: ChatAction) => this._progress.fire({ kind: 'action', resource: chat, action });
		const partId = `${turnId}-fixture`;
		const toolCallId = `${turnId}-edit`;
		try {
			emit({ type: ActionType.ChatResponsePart, turnId, part: { kind: ResponsePartKind.Markdown, id: partId, content: 'Pi Fixture is ready.' } });
			await timeout(prompt.trim() === 'wait' ? 10000 : 300, cancellation.token);
			if (prompt.trim() === 'wait') {
				emit({ type: ActionType.ChatTurnComplete, turnId, duration: 10000 });
				return;
			}
			const file = joinPath(this._workspace, 'pi-fixture.txt');
			const toolInput = { path: file.fsPath };
			emit({ type: ActionType.ChatToolCallStart, turnId, toolCallId, toolName, displayName: 'Edit fixture file' });
			emit({ type: ActionType.ChatToolCallReady, turnId, toolCallId, invocationMessage: 'Editing two independent lines', toolInput: JSON.stringify(toolInput), confirmed: ToolCallConfirmationReason.NotNeeded });
			const tracker = this._instantiationService.createInstance(FileEditTracker, { storage: context.resource, chat }, () => context.owner.get().toString(), provider, { toUri: URI.file, toFileServiceUri: URI.file });
			try {
				const info = await lstat(file.fsPath);
				if (!info.isFile() || info.nlink !== 1 || !extUriBiasedIgnorePathCase.isEqual(URI.file(await realpath(file.fsPath)), file)) {
					throw new Error('Fixture requires an ordinary file inside the isolated workspace');
				}
				await tracker.trackEditStart(file.fsPath, undefined, toolInput);
				const original = await readFile(file.fsPath, 'utf8');
				const edited = original.replace(/^fixture-one: before(?=\r?$)/m, 'fixture-one: after').replace(/^fixture-two: before(?=\r?$)/m, 'fixture-two: after');
				if (edited === original || cancellation.token.isCancellationRequested) {
					throw new Error('Reset the fixture or retry after cancellation');
				}
				try {
					await writeFile(file.fsPath, edited, 'utf8');
				} finally {
					await tracker.completeEdit(file.fsPath, toolInput);
				}
				const edit = await tracker.takeCompletedEdit(turnId, toolCallId, file.fsPath, toolName, toolInput, model, false, undefined, key);
				emit({ type: ActionType.ChatToolCallComplete, turnId, toolCallId, result: { success: true, pastTenseMessage: 'Edited the fixture file', content: edit ? [edit] : [] } });
			} catch (error) {
				await tracker.takeCompletedEdit(turnId, toolCallId, file.fsPath, toolName, toolInput, model, false, undefined, key);
				emit({ type: ActionType.ChatToolCallComplete, turnId, toolCallId, result: { success: false, pastTenseMessage: 'Fixture edit failed', error: { message: String(error) } } });
			} finally {
				tracker.dispose();
			}
			emit({ type: ActionType.ChatDelta, turnId, partId, content: ' Check the native review controls.' });
			emit({ type: ActionType.ChatTurnComplete, turnId, duration: 300 });
		} catch (error) {
			if (!cancellation.token.isCancellationRequested) {
				throw error;
			}
		} finally {
			this._running.delete(key);
			cancellation.dispose();
			await this._saveTurns(chat, context.resource, turnId);
		}
	}

	async materializeChat(): Promise<void> { }
	async setWorkingDirectory(): Promise<void> { throw new Error('Pi Fixture uses a fixed workspace'); }
	getOrCreateActiveClient(_chat: URI, _context: URI | IAgentChatContext, client: { clientId: string; displayName?: string }): IActiveClient {
		return { clientId: client.clientId, displayName: client.displayName, tools: [], customizations: [] };
	}
	removeActiveClient(): void { }
	onClientToolCallComplete(): void { }
	respondToPermissionRequest(): void { }
	respondToUserInputRequest(): void { }
	async resolveChatConfig() { return { schema: { type: 'object' as const, properties: {} }, values: {} }; }
	getInheritedChatConfig(): undefined { return undefined; }
	async chatConfigCompletions() { return { items: [] }; }
	async getChatCustomizations() { return []; }
	async listChatsToMigrate() { return []; }
	async getChatMetadata(chat: URI, context: URI | IAgentChatContext) {
		const turns = await this._readTurns(resolveAgentChatContext(context, chat).resource);
		if (!turns.length) {
			return undefined;
		}
		const startTime = Date.parse(turns[0].startedAt ?? '') || Date.now();
		return { chat, startTime, modifiedTime: Date.parse(turns.at(-1)?.startedAt ?? '') || startTime, workingDirectories: [this._workspace] };
	}
	getProtectedResources() { return []; }
	async authenticate(): Promise<boolean> { return false; }
	async shutdown(): Promise<void> {
		for (const cancellation of this._running.values()) {
			cancellation.cancel();
		}
	}
}
