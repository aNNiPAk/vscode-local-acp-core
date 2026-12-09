/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { fromNow } from '../../../../../base/common/date.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { getErrorMessage } from '../../../../../base/common/errors.js';
import { isUriComponents, URI } from '../../../../../base/common/uri.js';
import { ServicesAccessor } from '../../../../../editor/browser/editorExtensions.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Categories } from '../../../../../platform/action/common/actionCommonCategories.js';
import { Action2, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IAgentSessionsService } from '../agentSessions/agentSessionsService.js';
import { ChatContextKeys } from '../../common/actions/chatContextKeys.js';
import { ChatAgentLocation, ChatModeKind, ChatPermissionLevel } from '../../common/constants.js';
import { IChatRequestModel, IChatResponseModel, Response } from '../../common/model/chatModel.js';
import { toPasteVariableEntry } from '../../common/attachments/chatVariableEntries.js';
import { ChatQuestionCarouselData } from '../../common/model/chatProgressTypes/chatQuestionCarouselData.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import type { IChatQuestionAnswers } from '../../common/chatService/chatService.js';
import { convertLegacyChatSessionTiming, IChatService, IChatToolInvocation, ToolConfirmKind } from '../../common/chatService/chatService.js';
import { ChatViewPaneTarget, IChatWidgetService } from '../chat.js';
import { IStorageService, StorageScope } from '../../../../../platform/storage/common/storage.js';
import { AUTOPILOT_DONT_SHOW_AGAIN_KEY, AUTO_APPROVE_DONT_SHOW_AGAIN_KEY } from '../../common/chatPermissionStorageKeys.js';
import { resetShownWarnings } from '../../common/chatPermissionWarnings.js';
import { OpenAgentHostStateFileAction } from './openAgentHostStateFileAction.js';
import { IAgentConnection, IAgentHostService } from '../../../../../platform/agentHost/common/agentService.js';
import { IAgentHostConnectionsService } from '../../../../../platform/agentHost/common/agentHostConnectionsService.js';
import { type AgentSandboxCertificateOperation, COPILOT_CLI_AGENT_PROVIDER_ID } from '../../../../../platform/agentHost/common/agent.js';
import { AGENT_HOST_ENABLED_CONTEXT_KEY } from '../../../../../platform/agentHost/common/agentHostEnablementService.js';
import { StateComponents } from '../../../../../platform/agentHost/common/state/sessionState.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IWorkspaceTrustManagementService } from '../../../../../platform/workspace/common/workspaceTrust.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { IProgressService, ProgressLocation } from '../../../../../platform/progress/common/progress.js';
import { IChatEntitlementService } from '../../../../services/chat/common/chatEntitlementService.js';
import { ILanguageModelsService } from '../../common/languageModels.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';

function uriReplacer(_key: string, value: unknown): unknown {
	if (URI.isUri(value)) {
		return value.toString();
	}

	if (isUriComponents(value)) {
		// This shouldn't be necessary but it seems that some URIs in ChatModels aren't properly revived
		return URI.from(value).toString();
	}

	return value;
}

export function registerChatDeveloperActions() {
	registerAction2(LogChatInputHistoryAction);
	registerAction2(LogChatIndexAction);
	registerAction2(InspectChatModelAction);
	registerAction2(InspectChatModelReferencesAction);
	registerAction2(InspectAgentHostSubscriptionsAction);
	registerAction2(ResetChatPermissionWarningDialogsAction);
	registerAction2(OpenAgentHostStateFileAction);
	registerAction2(ManageTrustedCAAction);
	registerAction2(InstallTrustedCAAction);
	registerAction2(RotateTrustedCAAction);
	registerAction2(RemoveTrustedCAAction);
}

export class InstallTrustedCAAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.chat.installTrustedCA',
			title: localize2('workbench.action.chat.installTrustedCA.label', "Install Trusted CA"),
			category: localize2('sandbox', "Sandbox"),
			f1: false,
			precondition: AGENT_HOST_ENABLED_CONTEXT_KEY,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await runSandboxCertificateCommand(accessor, 'install');
	}
}

export class RemoveTrustedCAAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.chat.removeTrustedCA',
			title: localize2('workbench.action.chat.removeTrustedCA.label', "Remove Trusted CA"),
			category: localize2('sandbox', "Sandbox"),
			f1: false,
			precondition: AGENT_HOST_ENABLED_CONTEXT_KEY,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await runSandboxCertificateCommand(accessor, 'remove');
	}
}

export class RotateTrustedCAAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.chat.rotateTrustedCA',
			title: localize2('workbench.action.chat.rotateTrustedCA.label', "Rotate Trusted CA"),
			category: localize2('sandbox', "Sandbox"),
			f1: false,
			precondition: AGENT_HOST_ENABLED_CONTEXT_KEY,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await runSandboxCertificateCommand(accessor, 'rotate');
	}
}

export class ManageTrustedCAAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.chat.manageTrustedCA',
			title: localize2('workbench.action.chat.manageTrustedCA.label', "Manage Trusted CA"),
			category: localize2('sandbox', "Sandbox"),
			f1: true,
			precondition: AGENT_HOST_ENABLED_CONTEXT_KEY,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await runSandboxCertificateCommand(accessor);
	}
}

const hostCertificateOperations = new WeakMap<IAgentHostService, { operation: AgentSandboxCertificateOperation; promise: Promise<void> }>();

async function runSandboxCertificateCommand(accessor: ServicesAccessor, operation?: AgentSandboxCertificateOperation): Promise<void> {
	const dialogService = accessor.get(IDialogService);
	const agentHostService = accessor.get(IAgentHostService);
	const environmentService = accessor.get(IWorkbenchEnvironmentService);
	const entitlementService = accessor.get(IChatEntitlementService);
	const progressService = accessor.get(IProgressService);
	if (!operation) {
		const selected = await accessor.get(IQuickInputService).pick<IQuickPickItem & { operation: AgentSandboxCertificateOperation }>([
			{ label: localize('agentHost.sandboxCertificate.installChoice', "Install"), description: localize('agentHost.sandboxCertificate.installDescription', "Trust the sandbox CA"), operation: 'install' },
			{ label: localize('agentHost.sandboxCertificate.rotateChoice', "Rotate"), description: localize('agentHost.sandboxCertificate.rotateDescription', "Replace and trust the sandbox CA"), operation: 'rotate' },
			{ label: localize('agentHost.sandboxCertificate.removeChoice', "Remove"), description: localize('agentHost.sandboxCertificate.removeDescription', "Remove OS trust; keep the certificate"), operation: 'remove' },
		], {
			title: localize('agentHost.sandboxCertificate.manageTitle', "Manage Trusted CA"),
			placeHolder: localize('agentHost.sandboxCertificate.manageLocalPlaceholder', "Select a certificate action for this computer"),
		});
		if (!selected) {
			return;
		}
		operation = selected.operation;
	}
	if (entitlementService.sentiment.hidden) {
		await dialogService.info(localize('agentHost.sandboxCertificate.managementAiDisabled', "Sandbox certificate management is unavailable while AI features are disabled."));
		return;
	}
	if (environmentService.remoteAuthority || !agentHostService.manageHostSandboxCertificate) {
		await dialogService.info(localize('agentHost.sandboxCertificate.localManagementUnavailable', "Local sandbox certificate management is unavailable in this window. Open a local desktop window of VS Code on the computer whose certificate you want to manage."));
		return;
	}
	const pending = hostCertificateOperations.get(agentHostService);
	if (pending) {
		if (pending.operation === operation) {
			await pending.promise;
		} else {
			await dialogService.info(localize('agentHost.sandboxCertificate.operationPending', "A sandbox certificate operation is already in progress on this computer. Wait for it to finish, then try again."));
		}
		return;
	}
	const selectedOperation = operation;
	const promise = (async () => {
		try {
			const confirmation = await dialogService.confirm({
				type: 'warning',
				message: selectedOperation === 'install'
					? localize('agentHost.sandboxCertificate.confirmLocal', "Install the sandbox certificate?")
					: selectedOperation === 'rotate'
						? localize('agentHost.sandboxCertificate.confirmRotateLocal', "Rotate the sandbox certificate?")
						: localize('agentHost.sandboxCertificate.confirmRemoveLocal', "Remove sandbox certificate trust?"),
				detail: selectedOperation === 'install'
					? localize('agentHost.sandboxCertificate.confirmLocalDetail', "Adds the sandbox CA to this host's OS trust store, replacing it if needed. Running tools may need to restart.")
					: selectedOperation === 'rotate'
						? localize('agentHost.sandboxCertificate.confirmRotateLocalDetail', "Replaces the shared sandbox CA and private key and trusts the new CA. Running tools may need to restart.")
						: localize('agentHost.sandboxCertificate.confirmRemoveLocalDetail', "Removes OS trust for the shared sandbox CA but keeps its certificate and private key. Tools relying on OS trust may stop working."),
				primaryButton: selectedOperation === 'install'
					? localize('agentHost.sandboxCertificate.confirmInstall', "&&Install")
					: selectedOperation === 'rotate'
						? localize('agentHost.sandboxCertificate.confirmRotate', "&&Rotate")
						: localize('agentHost.sandboxCertificate.confirmRemove', "&&Remove"),
			});
			if (!confirmation.confirmed) {
				return;
			}
			if (entitlementService.sentiment.hidden) {
				throw new Error(localize('agentHost.sandboxCertificate.managementAiDisabled', "Sandbox certificate management is unavailable while AI features are disabled."));
			}
			await progressService.withProgress({
				location: ProgressLocation.Notification,
				title: selectedOperation === 'install'
					? localize('agentHost.sandboxCertificate.installingLocal', "Installing the sandbox certificate on this computer")
					: selectedOperation === 'rotate'
						? localize('agentHost.sandboxCertificate.rotatingLocal', "Rotating the sandbox certificate on this computer")
						: localize('agentHost.sandboxCertificate.removingLocal', "Removing sandbox certificate trust on this computer"),
			}, () => agentHostService.manageHostSandboxCertificate!(COPILOT_CLI_AGENT_PROVIDER_ID, selectedOperation));
			await dialogService.info(selectedOperation === 'install'
				? localize('agentHost.sandboxCertificate.installedLocal', "The sandbox certificate is trusted on this computer. Running tools may need to restart.")
				: selectedOperation === 'rotate'
					? localize('agentHost.sandboxCertificate.rotatedLocal', "The sandbox certificate was rotated and trusted on this computer. Running tools may need to restart.")
					: localize('agentHost.sandboxCertificate.removedLocal', "The sandbox certificate was removed from OS trust on this computer. The stored certificate authority was kept."));
		} catch (error) {
			await dialogService.error(selectedOperation === 'install'
				? localize('agentHost.sandboxCertificate.installFailed', "Could not install the sandbox certificate")
				: selectedOperation === 'rotate'
					? localize('agentHost.sandboxCertificate.rotateFailed', "Could not rotate the sandbox certificate")
					: localize('agentHost.sandboxCertificate.removeFailed', "Could not remove sandbox certificate trust"), getErrorMessage(error));
		}
	})();
	hostCertificateOperations.set(agentHostService, { operation: selectedOperation, promise });
	try {
		await promise;
	} finally {
		hostCertificateOperations.delete(agentHostService);
	}
}

function formatChatModelReferenceInspection(accessor: ServicesAccessor): string {
	const chatService = accessor.get(IChatService);
	const agentSessionsService = accessor.get(IAgentSessionsService);
	const debugInfo = chatService.getChatModelReferenceDebugInfo();
	const referencedModels = debugInfo.models.filter(model => model.referenceCount > 0);
	const pendingEditModels = debugInfo.models.filter(model => model.hasPendingEdits);
	const pendingDisposalModels = debugInfo.models.filter(model => model.pendingDisposal);

	let output = '# Chat Model References\n\n';
	output += `- Live models: ${debugInfo.totalModels}\n`;
	output += `- Live references: ${debugInfo.totalReferences}\n`;
	output += `- Models with active references: ${referencedModels.length}\n`;
	output += `- Models with pending edits: ${pendingEditModels.length}\n`;
	output += `- Models pending disposal: ${pendingDisposalModels.length}\n\n`;
	output += 'Created by shows who loaded or created the model. Holders shows who currently keeps the model alive.\n\n';

	if (!debugInfo.models.length) {
		output += 'No live chat models.\n';
		return output;
	}

	for (const model of debugInfo.models) {
		const liveModel = chatService.getSession(model.sessionResource);
		const agentSession = agentSessionsService.getSession(model.sessionResource);
		const archived = agentSession ? agentSession.isArchived() : 'unknown';
		const age = liveModel ? fromNow(liveModel.timing.created, true, true, true) : 'unknown';

		output += `## ${model.title || '(untitled)'}\n\n`;
		output += `- Session: ${model.sessionResource.toString()}\n`;
		output += `- Created by: ${model.createdBy}\n`;
		output += `- Archived: ${archived}\n`;
		output += `- Age: ${age}\n`;
		output += `- Initial location: ${model.initialLocation}\n`;
		output += `- Imported: ${model.isImported}\n`;
		output += `- Pending edits: ${model.hasPendingEdits}\n`;
		output += `- Background keep-alive enabled: ${model.willKeepAlive}\n`;
		output += `- Pending disposal: ${model.pendingDisposal}\n`;
		output += `- Reference count: ${model.referenceCount}\n`;

		if (model.holders.length) {
			output += '- Holders:\n';
			for (const holder of model.holders) {
				output += `  - ${holder.holder}: ${holder.count}\n`;
			}
		} else {
			output += '- Holders: none\n';
		}

		output += '\n';
	}

	return output;
}

class LogChatInputHistoryAction extends Action2 {
	static readonly ID = 'workbench.action.chat.logInputHistory';

	constructor() {
		super({
			id: LogChatInputHistoryAction.ID,
			title: localize2('workbench.action.chat.logInputHistory.label', "Log Chat Input History"),
			icon: Codicon.attach,
			category: Categories.Developer,
			f1: true,
			precondition: ChatContextKeys.enabled
		});
	}

	override async run(accessor: ServicesAccessor, ...args: unknown[]): Promise<void> {
		const chatWidgetService = accessor.get(IChatWidgetService);
		chatWidgetService.lastFocusedWidget?.logInputHistory();
	}
}

class LogChatIndexAction extends Action2 {
	static readonly ID = 'workbench.action.chat.logChatIndex';

	constructor() {
		super({
			id: LogChatIndexAction.ID,
			title: localize2('workbench.action.chat.logChatIndex.label', "Log Chat Index"),
			icon: Codicon.attach,
			category: Categories.Developer,
			f1: true,
			precondition: ChatContextKeys.enabled
		});
	}

	override async run(accessor: ServicesAccessor, ...args: unknown[]): Promise<void> {
		const chatService = accessor.get(IChatService);
		chatService.logChatIndex();
	}
}

function isLocalACPAllowed(accessor: ServicesAccessor, environment: IWorkbenchEnvironmentService): boolean {
	return environment.isExtensionDevelopment ||
		(accessor.get(IConfigurationService).inspect<boolean>('localAcp.enabled').userLocalValue === true &&
			accessor.get(IWorkspaceTrustManagementService).isWorkspaceTrusted());
}

function localACPResultText(details: unknown): string | undefined {
	return details && typeof details === 'object' && 'output' in details && typeof details.output === 'string'
		? details.output.slice(0, 16384) : undefined;
}

function getLocalACPToolStates(response: IChatResponseModel) {
	return response.response.value.flatMap(part => {
		if (part.kind === 'toolInvocationSerialized') {
			const denied = part.isConfirmed === false ||
				(typeof part.isConfirmed === 'object' &&
					(part.isConfirmed.type === ToolConfirmKind.Denied || part.isConfirmed.type === ToolConfirmKind.Skipped));
			return [{
				id: part.toolCallId, name: part.toolId,
				status: denied || part.resultError ? 'failed' : part.isComplete ? 'completed' : 'pending',
				stage: denied ? 'denied' : 'historical',
				resultText: part.isComplete && !denied ? localACPResultText(part.resultDetails) : undefined,
			}];
		}
		if (part.kind !== 'toolInvocation') {
			return [];
		}
		const state = part.state.get();
		let status: 'pending' | 'in_progress' | 'completed' | 'failed' = 'pending';
		let stage = 'preparing';
		switch (state.type) {
			case IChatToolInvocation.StateKind.WaitingForConfirmation: stage = 'awaiting-confirmation'; break;
			case IChatToolInvocation.StateKind.WaitingForPostApproval: stage = 'awaiting-result-approval'; break;
			case IChatToolInvocation.StateKind.WaitingForAuthentication: stage = 'awaiting-authentication'; break;
			case IChatToolInvocation.StateKind.Executing: status = 'in_progress'; stage = 'running'; break;
			case IChatToolInvocation.StateKind.Cancelled: status = 'failed'; stage = state.source || state.reason === ToolConfirmKind.Denied ? 'denied' : 'cancelled'; break;
			case IChatToolInvocation.StateKind.Completed: {
				const decision = state.postConfirmed ?? state.confirmed;
				const denied = decision.type === ToolConfirmKind.Denied || decision.type === ToolConfirmKind.Skipped;
				status = denied || state.resultError ? 'failed' : 'completed';
				stage = denied ? 'denied' : state.resultError ? 'error' : 'finished';
				break;
			}
		}
		const resultText = state.type === IChatToolInvocation.StateKind.Completed && stage !== 'denied'
			? localACPResultText(state.resultDetails) : undefined;
		return [{ id: part.toolCallId, name: part.toolId, status, stage, resultText }];
	});
}

function getLocalACPResponseParts(response: IChatResponseModel, tools = getLocalACPToolStates(response)) {
	const byId = new Map(tools.map(tool => [tool.id, tool]));
	return response.response.value.map((part, index) => {
		if (part.kind === 'markdownContent' || part.kind === 'markdownVuln' || part.kind === 'warning' || part.kind === 'info') {
			return { kind: 'text' as const, index, text: part.content.value };
		}
		if (part.kind === 'inlineReference') {
			const ref = part.inlineReference;
			const uri = 'uri' in ref ? ref.uri : ref;
			const range = 'uri' in ref ? ref.range : undefined;
			if (URI.isUri(uri) && uri.scheme === 'file' && !uri.authority && !uri.query && !uri.fragment && /^\/[a-zA-Z]:\//.test(uri.path)) {
				const segments = uri.path.split('/');
				const fileName = segments.at(-1) || uri.path;
				const validLine = (n: number) => Number.isSafeInteger(n) && n > 0;
				const start = range?.startLineNumber;
				const end = range?.endLineNumber;
				const line = start && validLine(start) ? `#L${start}${end && validLine(end) && end > start ? `-L${end}` : ''}` : '';
				const href = 'file://' + segments.map((s, i) => i === 1 ? s : encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/') + line;
				const label = (fileName + (line ? `:${start}` : '')).replace(/[\\\[\]]/g, '\\$&');
				return { kind: 'text' as const, index, text: `[${label}](<${href}>)` };
			}
			const inline = new Response([part]);
			try {
				return { kind: 'text' as const, index, text: inline.getMarkdown() };
			} finally {
				inline.dispose();
			}
		}
		if (part.kind === 'toolInvocation' || part.kind === 'toolInvocationSerialized') {
			const tool = byId.get(part.toolCallId);
			return tool && { kind: 'tool' as const, index, tool };
		}
		return undefined;
	}).filter(part => part !== undefined);
}

async function persistLocalACPModel(chat: IChatService, model: { readonly sessionId: string }, requestId: string) {
	const store = (chat as unknown as { _chatSessionStore?: { storeSessions?: (models: unknown[]) => Promise<void>; readSession?: (id: string) => Promise<{ value?: { requests?: { requestId?: string }[] } } | undefined> } })._chatSessionStore;
	if (typeof store?.storeSessions !== 'function' || typeof store?.readSession !== 'function' || typeof model.sessionId !== 'string') {
		throw new Error('Local chat persistence is unavailable.');
	}
	await store.storeSessions([model]);
	const saved = await store.readSession(model.sessionId);
	if (!saved?.value?.requests?.some(savedRequest => savedRequest.requestId === requestId)) {
		throw new Error('Local chat could not be saved.');
	}
}

function localACPWorkspaceMatches(context: IWorkspaceContextService, primary: unknown, roots: unknown): boolean {
	const folders = context.getWorkspace().folders;
	return typeof primary === 'string' && Array.isArray(roots) && roots[0] === primary &&
		folders.length === roots.length && folders.every((folder, index) =>
			folder.uri.scheme === 'file' && !folder.uri.authority && folder.uri.toString() === roots[index]);
}

const localACPInteractionIds = new WeakMap<object, string>();
function localACPInteractionId(value: object) {
	let id = localACPInteractionIds.get(value);
	if (!id) {
		id = generateUuid();
		localACPInteractionIds.set(value, id);
	}
	return id;
}

function localACPInteractions(response: IChatResponseModel) {
	const items = [];
	for (const part of response.response.value) {
		if (part.kind === 'toolInvocation' && !part.toolSpecificData && !part.otherClientToolCall) {
			const state = part.state.get();
			if (state.type !== IChatToolInvocation.StateKind.WaitingForConfirmation) {
				continue;
			}
			const message = state.confirmationMessages;
			if (!message?.title || !message.message || message.customOptions?.length || message.terminalCustomActions?.length || message.feedback || message.confirmResults) {
				continue;
			}
			const plain = (value: string | { value: string } | undefined) => typeof value === 'string' ? value : value?.value ?? '';
			const description = [plain(message.message), plain(message.disclaimer)].filter(Boolean).join('\n\n');
			if (!description || description.length > 12000) {
				continue;
			}
			items.push({
				view: { id: localACPInteractionId(state), kind: 'permission', toolCallId: part.toolCallId, title: plain(message.title), description },
				resolve(value: unknown) {
					if (part.state.get() !== state || (value !== 'allow' && value !== 'deny')) { return false; }
					state.confirm(value === 'allow' ? { type: ToolConfirmKind.UserAction } : { type: ToolConfirmKind.Denied, source: 'user' });
					return true;
				},
			});
		} else if (part instanceof ChatQuestionCarouselData && !part.isUsed && !part.terminalId &&
			part.questions.length > 0 && part.questions.length <= 8 && part.questions.every(question =>
				!question.password && !question.validation && (question.type === 'text' ||
					(question.type === 'singleSelect' && !!question.options?.length)))) {
			const questions = part.questions;
			const fields = questions.map((question, index) => ({
				key: 'q' + index, title: question.title, description: [typeof question.message === 'string' ? question.message : question.message?.value, question.description].filter(Boolean).join('\n'),
				required: question.required !== false, options: question.type === 'singleSelect' ? question.options : undefined,
				freeform: question.allowFreeformInput === true,
			}));
			items.push({
				view: { id: localACPInteractionId(part), kind: 'questions', fields,
					message: typeof part.message === 'string' ? part.message : part.message?.value },
				resolve(value: unknown) {
					if (part.isUsed) { return false; }
					if (value === null && part.allowSkip) {
						part.submittedByUser = true;
						part.dismiss(undefined);
						return true;
					}
					if (!value || typeof value !== 'object') { return false; }
					const entries: [string, IChatQuestionAnswers[string]][] = [];
					for (const [index, field] of fields.entries()) {
						const answer: unknown = (value as Record<string, unknown>)[field.key];
						if (answer === undefined && !field.required) { continue; }
						if (typeof answer !== 'string' || answer.length > 8192 || (field.required && !answer.trim())) { return false; }
						if (!field.options) {
							entries.push([questions[index].id, answer]);
						} else if (field.options.some(option => option.value === answer || option.label === answer)) {
							const selected = field.options.find(option => option.value === answer || option.label === answer)!;
							entries.push([questions[index].id, { selectedValue: selected.value }]);
						} else if (field.freeform) {
							entries.push([questions[index].id, { freeformValue: answer }]);
						} else { return false; }
					}
					part.submittedByUser = true;
					part.dismiss(Object.fromEntries(entries));
					return true;
				},
			});
		}
	}
	return items;
}

async function runLocalACP(accessor: ServicesAccessor, [operation, workspaceUri, sessionId, turnId, text, modelId, endpoint, files, mode = ChatModeKind.Agent, roots = [workspaceUri]]: readonly unknown[]) {
	const environment = accessor.get(IWorkbenchEnvironmentService);
	const context = accessor.get(IWorkspaceContextService);
	const chat = accessor.get(IChatService);
	const widgets = accessor.get(IChatWidgetService);
	const configuration = accessor.get(IConfigurationService);
	const workspace = context.getWorkspace();
	const validWorkspace = () => context.getWorkspace().id === workspace.id &&
		localACPWorkspaceMatches(context, workspaceUri, roots);
	if (!isLocalACPAllowed(accessor, environment) || environment.remoteAuthority || !validWorkspace()) {
		throw new Error('Expected a matching local workspace.');
	}

	if (operation === 'create') {
		const reference = chat.startNewLocalSession(ChatAgentLocation.Chat);
		try {
			const resource = reference.object.sessionResource;
			const widget = await widgets.openSession(resource, ChatViewPaneTarget);
			if (!validWorkspace() || widget?.viewModel?.model !== reference.object) {
				throw new Error('Could not open the new Local Harness session.');
			}
			return resource.toString();
		} finally {
			reference.dispose();
		}
	}
	if (typeof sessionId !== 'string') {
		throw new Error('Expected a Local Harness session ID.');
	}
	const resource = URI.parse(sessionId);
	if (resource.scheme !== 'vscode-chat-session' || resource.authority !== 'local') {
		throw new Error('Expected a Local Harness session ID.');
	}
	if (operation === 'attach') {
		const item = (await chat.getLocalSessionHistory()).find(entry =>
			entry.sessionResource.toString() === sessionId &&
			(!entry.workingDirectory || entry.workingDirectory.toString() === workspaceUri));
		if (!item || !validWorkspace()) {
			return false;
		}
		const ref = await chat.acquireOrLoadSession(resource, ChatAgentLocation.Chat, CancellationToken.None, 'Local ACP attach');
		try {
			if (!ref || ('isImported' in ref.object && ref.object.isImported === true) || !validWorkspace()) {
				return false;
			}
			const widget = await widgets.openSession(resource, ChatViewPaneTarget);
			return validWorkspace() && widget?.viewModel?.model === ref.object;
		} finally {
			ref?.dispose();
		}
	}
	const model = chat.getSession(resource);
	const widget = widgets.getWidgetBySessionResource(resource);
	if (operation === 'selected-model' || operation === 'model-options' || operation === 'set-model') {
		if (!model || widget?.viewModel?.model !== model || ('isImported' in model && model.isImported === true)) {
			return undefined;
		}
		if (operation === 'selected-model') {
			return resolveLocalACPSelectedModel(accessor, widget.input.currentLanguageModel);
		}
		const models = accessor.get(ILanguageModelsService);
		const identifiers = [...new Set(models.getLanguageModelGroups('customendpoint').flatMap(group => group.modelIdentifiers))];
		if (operation === 'set-model') {
			if (typeof modelId !== 'string' || model.requestInProgress.get()) {
				return false;
			}
			const matches = identifiers.filter(id => models.lookupLanguageModel(id)?.id === modelId);
			if (matches.length !== 1 || !(await resolveLocalACPSelectedModel(accessor, matches[0])) ||
				!validWorkspace() || widgets.getWidgetBySessionResource(resource) !== widget ||
				widget.viewModel?.model !== model || model.requestInProgress.get()) {
				return false;
			}
			return await widget.input.requestModelByIdentifier(matches[0]) && widget.input.currentLanguageModel === matches[0];
		}
		const current = widget.input.currentLanguageModel;
		const choices = await Promise.all(identifiers.map(async id => {
			const resolved = await resolveLocalACPSelectedModel(accessor, id);
			return resolved ? { id, value: resolved.modelId, name: models.lookupLanguageModel(id)?.name ?? resolved.modelId } : undefined;
		}));
		if (!validWorkspace() || widgets.getWidgetBySessionResource(resource) !== widget || widget.viewModel?.model !== model) {
			return undefined;
		}
		const allowed = choices.filter(choice => choice !== undefined);
		return { currentValue: allowed.find(choice => choice.id === current)?.value,
			options: allowed.map(({ value, name }) => ({ value, name })) };
	}
	if (!model || ('isImported' in model && model.isImported === true) || typeof turnId !== 'string') {
		throw new Error('The attached Local Harness session is no longer open.');
	}
	const belongsToTurn = (request: IChatRequestModel) => request.agentHostMetadata?.localACP === turnId;
	if (operation === 'read' || operation === 'cancel' || operation === 'resolve-interaction') {
		const request = model.getRequests().find(belongsToTurn);
		const response = request?.response;
		if (!response) {
			return undefined;
		}
		if (operation === 'cancel') {
			if (!response.isComplete && request === model.getRequests().at(-1)) {
				await chat.cancelCurrentRequestForSession(resource, 'Local ACP');
			}
			return undefined;
		}
		if (operation === 'resolve-interaction') {
			if (response.isComplete || request !== model.getRequests().at(-1) ||
				configuration.getValue<boolean>('chat.tools.global.autoApprove') ||
				configuration.getValue<boolean>('chat.tools.terminal.enableAutoApprove') ||
				!text || typeof text !== 'object' || !('id' in text) || !('value' in text)) { return false; }
			return localACPInteractions(response).find(item => item.view.id === text.id)?.resolve(text.value) ?? false;
		}
		if (response.isComplete) {
			await persistLocalACPModel(chat, model, request.id);
		}
		return {
			parts: getLocalACPResponseParts(response), complete: response.isComplete,
			interactions: response.isComplete ? [] : localACPInteractions(response).map(item => item.view),
			cancelled: response.isCanceled, failed: !!response.result?.errorDetails,
		};
	}
	const hasContext = operation === 'submit-with-files' || operation === 'submit-with-context';
	if ((operation !== 'submit' && !hasContext) || typeof text !== 'string' || typeof modelId !== 'string' ||
		typeof endpoint !== 'string' || !text.trim() || /^\s*[@/]/.test(text) ||
		(mode !== ChatModeKind.Agent && mode !== ChatModeKind.Ask && mode !== ChatModeKind.Edit)) {
		throw new Error('Expected a plain chat prompt and a configured local model.');
	}
	const identifier = await validateLocalACPModel(accessor, modelId, endpoint);
	if (configuration.getValue<boolean>('chat.tools.global.autoApprove') ||
		configuration.getValue<boolean>('chat.tools.terminal.enableAutoApprove')) {
		throw new Error('Disable global and terminal auto-approval in the Local ACP profile.');
	}
	if (!identifier || !validWorkspace() || chat.getSession(resource) !== model || widget?.viewModel?.model !== model) {
		throw new Error('The configured local model or workspace is unavailable.');
	}
	if (model.requestInProgress.get() || model.getRequests().some(belongsToTurn)) {
		throw new Error('The Local Harness session already has a pending or duplicate turn.');
	}
	if (hasContext && (!Array.isArray(files) || !files.length || files.length > 32)) {
		throw new Error('Expected up to 32 attachments.');
	}
	let embeddedBytes = 0;
	const attachedContext = hasContext && Array.isArray(files) ? files.map(file => {
		if (operation === 'submit-with-context' && file?.kind === 'text') {
			if (typeof file.name !== 'string' || !file.name || file.name.length > 120 || typeof file.text !== 'string') {
				throw new Error('Invalid text attachment.');
			}
			embeddedBytes += new TextEncoder().encode(file.text).length;
			if (embeddedBytes > 256 * 1024) {
				throw new Error('Embedded text exceeds 256 KiB per prompt.');
			}
			return toPasteVariableEntry(file.name, file.text);
		}
		const uri = URI.parse(typeof file?.uri === 'string' ? file.uri : '');
		if (uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment || !context.isInsideWorkspace(uri)) {
			throw new Error('Expected a local workspace file.');
		}
		const name = uri.path.split('/').filter(Boolean).pop() || uri.path;
		if (operation === 'submit-with-context' && file.kind === 'directory') {
			return { kind: 'directory' as const, id: uri.toString(), name, value: uri };
		}
		const { start, end } = file;
		if (start !== undefined || end !== undefined) {
			if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end >= 2147483647) {
				throw new Error('Invalid attachment line range.');
			}
		}
		const value = start === undefined ? uri : {
			uri, range: { startLineNumber: start, startColumn: 1, endLineNumber: end + 1, endColumn: 1 },
		};
		return { kind: 'file' as const, id: `${uri.toString()}#${start ?? ''}:${end ?? ''}`, name, value };
	}) : undefined;
	widget.input.setChatMode(mode, true, true);
	const result = await chat.sendRequest(resource, text, {
		attachedContext,
		userSelectedTools: widget.getModeRequestOptions().userSelectedTools,
		userSelectedModelId: identifier,
		noCommandDetection: true,
		metadata: { localACP: turnId },
		modeInfo: {
			kind: mode, isBuiltin: true, modeInstructions: undefined,
			telemetryModeId: mode, applyCodeBlockSuggestionId: undefined,
			permissionLevel: ChatPermissionLevel.Default,
		},
	});
	if (result.kind !== 'sent' || result.newSessionResource) {
		throw new Error('Local Harness did not start a turn in the original session.');
	}
	const response = await result.data.responseCreatedPromise;
	if (!response || !response.request || !belongsToTurn(response.request)) {
		throw new Error('Could not associate the Local Harness response with its request.');
	}
	return response.requestId;
}

async function listLocalACPModels(accessor: ServicesAccessor, endpoint: string) {
	const models = accessor.get(ILanguageModelsService);
	const candidates = new Map<string, string>();
	for (const identifier of models.getLanguageModelIds()) {
		const metadata = models.lookupLanguageModel(identifier);
		if (metadata?.vendor === 'customendpoint') {
			candidates.set(metadata.id, metadata.name);
		}
	}
	const configured = await Promise.all([...candidates].map(async ([value, name]) =>
		await validateLocalACPModel(accessor, value, endpoint) ? { value, name } : undefined));
	return configured.filter(model => model !== undefined);
}

async function resolveLocalACPSelectedModel(accessor: ServicesAccessor, identifier: string | undefined) {
	if (!identifier) {
		return undefined;
	}
	const models = accessor.get(ILanguageModelsService);
	const metadata = models.lookupLanguageModel(identifier);
	if (!metadata || metadata.vendor !== 'customendpoint') {
		return undefined;
	}
	const groups = models.getLanguageModelGroups('customendpoint').filter(group => group.modelIdentifiers.includes(identifier));
	const config = groups.length === 1 ? groups[0].group : undefined;
	if (!config || !Array.isArray(config.models)) {
		return undefined;
	}
	const candidates = config.models.filter(model => model?.id === metadata.id);
	if (candidates.length !== 1 || typeof candidates[0].url !== 'string') {
		return undefined;
	}
	let endpoint = candidates[0].url;
	if (!endpoint.includes('/responses') && !endpoint.includes('/chat/completions') && !endpoint.includes('/messages')) {
		endpoint = endpoint.replace(/\/$/, '');
		endpoint += /\/v\d+$/.test(endpoint) ? '/chat/completions' : '/v1/chat/completions';
	}
	return (await validateLocalACPModel(accessor, metadata.id, endpoint)) === identifier
		? { modelId: metadata.id, endpoint }
		: undefined;
}

async function validateLocalACPModel(accessor: ServicesAccessor, modelId: string, endpoint: string) {
	const environment = accessor.get(IWorkbenchEnvironmentService);
	const models = accessor.get(ILanguageModelsService);
	if (!isLocalACPAllowed(accessor, environment) || environment.remoteAuthority || !modelId) {
		return undefined;
	}
	let allowed: URL;
	try {
		allowed = new URL(endpoint);
	} catch {
		return undefined;
	}
	const ip = allowed.hostname.split('.').map(Number);
	const local = ip.length === 4 && ip.every(octet => Number.isInteger(octet) && octet >= 0 && octet <= 255) && (ip[0] === 127 || ip[0] === 10 ||
		(ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) ||
		(ip[0] === 192 && ip[1] === 168) ||
		(ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127));
	if ((!local && allowed.hostname !== '[::1]') ||
		(allowed.protocol !== 'http:' && allowed.protocol !== 'https:') ||
		allowed.username || allowed.password || allowed.search || allowed.hash ||
		!allowed.pathname.endsWith('/chat/completions')) {
		return undefined;
	}
	const vendor = 'customendpoint';
	const matches = await models.selectLanguageModels({ vendor, id: modelId });
	if (matches.length !== 1) {
		return undefined;
	}
	const identifier = matches[0];
	const metadata = models.lookupLanguageModel(identifier);
	const groups = models.getLanguageModelGroups(vendor).filter(group => group.modelIdentifiers.includes(identifier));
	if (metadata?.extension.value.toLowerCase() !== 'github.copilot-chat' || groups.length !== 1) {
		return undefined;
	}
	const config = groups[0].group;
	if (!config || config.url || !Array.isArray(config.models)) {
		return undefined;
	}
	const selected = config.models.filter(model => model && model.id === modelId);
	if (selected.length !== 1 || (selected[0].apiType ?? config.apiType ?? 'chat-completions') !== 'chat-completions' ||
		typeof selected[0].url !== 'string') {
		return undefined;
	}
	let modelUrl = selected[0].url;
	if (!modelUrl.includes('/responses') && !modelUrl.includes('/chat/completions') && !modelUrl.includes('/messages')) {
		if (modelUrl.endsWith('/')) { modelUrl = modelUrl.slice(0, -1); }
		modelUrl += /\/v\d+$/.test(modelUrl) ? '/chat/completions' : '/v1/chat/completions';
	}
	if (modelUrl !== allowed.href) {
		return undefined;
	}
	return identifier;
}

async function readLocalACPCatalog(accessor: ServicesAccessor, workspaceUri: string, sessionId: string | undefined, offset: number, live: boolean, roots: unknown = [workspaceUri]) {
	const environment = accessor.get(IWorkbenchEnvironmentService);
	const context = accessor.get(IWorkspaceContextService);
	const chat = accessor.get(IChatService);
	const agentSessions = accessor.get(IAgentSessionsService);
	const workspace = context.getWorkspace();
	if (!isLocalACPAllowed(accessor, environment) || environment.remoteAuthority ||
		!localACPWorkspaceMatches(context, workspaceUri, roots) || !Number.isSafeInteger(offset) || offset < 0) {
		throw new Error('Expected the current local workspace and a valid history offset.');
	}
	const checkWorkspace = () => {
		if (context.getWorkspace().id !== workspace.id ||
			!localACPWorkspaceMatches(context, workspaceUri, roots)) {
			throw new Error('Workspace changed during chat access.');
		}
	};
	const items = (await chat.getLocalSessionHistory()).filter(item =>
		item.sessionResource.scheme === 'vscode-chat-session' && item.sessionResource.authority === 'local' &&
		(!item.workingDirectory || item.workingDirectory.toString() === workspaceUri));
	checkWorkspace();
	if (!sessionId) {
		const ordered = [...new Map(items.map(item => [item.sessionResource.toString(), item])).entries()]
			.sort(([left], [right]) => left.localeCompare(right));
		const page = ordered.slice(offset, offset + 50);
		return {
			sessions: page.map(([sessionId, item]) => {
				const created = item.timing && new Date(convertLegacyChatSessionTiming(item.timing).created);
				return {
					sessionId, title: item.title, updatedAt: new Date(item.lastMessageDate).toISOString(),
					createdAt: created && Number.isFinite(created.getTime()) ? created.toISOString() : undefined,
					active: item.isActive, responseState: item.lastResponseState,
					archived: agentSessions.getSession(item.sessionResource)?.isArchived(),
					modelId: chat.getSession(item.sessionResource)?.getRequests().at(-1)?.modelId,
				};
			}),
			nextOffset: offset + page.length < ordered.length ? offset + page.length : undefined,
		};
	}
	const entry = items.find(item => item.sessionResource.toString() === sessionId);
	if (!entry) {
		return undefined;
	}
	const reference = await chat.acquireOrLoadSession(
		entry.sessionResource, ChatAgentLocation.Chat, CancellationToken.None, 'VS Code Local ACP catalog');
	if (!reference) {
		return undefined;
	}
	try {
		checkWorkspace();
		const model = reference.object;
		if (model.sessionResource.toString() !== sessionId || ('isImported' in model && model.isImported === true)) {
			return undefined;
		}
		const requests = model.getRequests();
		const revision = JSON.stringify(requests.map(request => [request.id, request.attempt, request.version]));
		const request = requests[offset];
		if (!request) {
			return { nextOffset: undefined, revision };
		}
		if (!live && request.response && !request.response.isComplete) {
			throw new Error('The chat has an in-progress response; retry after the turn completes.');
		}
		if (offset + 1 === requests.length && !model.requestInProgress.get() && requests.every(item => item.response?.isComplete)) {
			await persistLocalACPModel(chat, model, request.id);
			checkWorkspace();
			const currentRevision = JSON.stringify(model.getRequests().map(item => [item.id, item.attempt, item.version]));
			if (currentRevision !== revision) { throw new Error('The chat changed while saving history.'); }
		}
		const assistant = request.response?.response.getMarkdown();
		const tools = request.response ? getLocalACPToolStates(request.response) : [];
		const parts = request.response && getLocalACPResponseParts(request.response, tools);
		const toolTextSize = tools.reduce((size, tool) => size + (tool.resultText?.length ?? 0), 0);
		if (request.message.text.length + (assistant?.length ?? 0) + toolTextSize > 262144) {
			throw new Error('A historical turn exceeds the supported text size.');
		}
		return {
			revision,
			turn: {
				id: request.id, timestamp: request.timestamp, text: request.message.text, assistant,
				responseId: request.response?.id, responseTimestamp: request.response?.timestamp,
				modelId: request.modelId, cancelled: request.response?.isCanceled, pending: !request.response?.isComplete,
				tools, parts,
			},
			nextOffset: offset + 1 < requests.length ? offset + 1 : undefined,
		};
	} finally {
		reference.dispose();
	}
}

async function readLocalACPFixtureResponse(accessor: ServicesAccessor, expectedResource: string, expectedPrompt: string) {
	const environment = accessor.get(IWorkbenchEnvironmentService);
	const model = accessor.get(IChatWidgetService).lastFocusedWidget?.viewModel?.model;
	if (!isLocalACPAllowed(accessor, environment) || environment.remoteAuthority ||
		!model || model.sessionResource.scheme !== 'vscode-chat-session' ||
		model.sessionResource.authority !== 'local' || model.sessionResource.toString() !== expectedResource ||
		(expectedPrompt !== 'Reply to the local harness control request.' &&
			expectedPrompt !== 'Reply to the follow-up control request.' &&
			expectedPrompt !== 'Reply to the restart control request.')) {
		return undefined;
	}
	const request = model.getRequests().at(-1);
	if (request?.message.text !== expectedPrompt || !request.response) {
		return undefined;
	}
	return {
		text: request.response.response.getMarkdown(),
		complete: request.response.isComplete,
	};
}

async function inspectPersistedLocalACP(accessor: ServicesAccessor, expectedResource: string, reveal: boolean) {
	const environment = accessor.get(IWorkbenchEnvironmentService);
	const chat = accessor.get(IChatService);
	const widgets = accessor.get(IChatWidgetService);
	if (!isLocalACPAllowed(accessor, environment) || environment.remoteAuthority) {
		throw new Error('Expected a local development window.');
	}

	const entry = (reveal ? await chat.getLocalSessionHistory() : await chat.getHistorySessionItems()).find(item =>
		item.sessionResource.scheme === 'vscode-chat-session' &&
		item.sessionResource.authority === 'local' &&
		item.sessionResource.toString() === expectedResource);
	if (!entry) {
		return { found: false };
	}

	const reference = await chat.acquireOrLoadSession(
		entry.sessionResource, ChatAgentLocation.Chat, CancellationToken.None, 'Local ACP persistence probe');
	if (!reference) {
		return { found: true, loaded: false };
	}
	try {
		const requests = reference.object.getRequests();
		const first = requests[0];
		const second = requests[1];
		const fixtureHistory = requests.length === 2 && first?.message.text === 'Reply to the local harness control request.' &&
			second?.message.text === 'Reply to the follow-up control request.' &&
			first.response?.response.getMarkdown() === 'Local fixture response.' &&
			second.response?.response.getMarkdown() === 'Local fixture follow-up.';
		const widget = reveal ? await widgets.openSession(entry.sessionResource, ChatViewPaneTarget) : undefined;
		return {
			found: true,
			loaded: reference.object.sessionResource.toString() === expectedResource,
			revealed: widget?.viewModel?.model === reference.object,
			requests: requests.length,
			completed: requests.filter(request => request.response?.isComplete && !request.response.isCanceled).length,
			ordered: !!first && !!second && first.id !== second.id && first.timestamp <= second.timestamp,
			fixtureHistory,
			turns: fixtureHistory ? requests.map(request => ({
				requestId: request.id,
				timestamp: request.timestamp,
				user: request.message.text,
				assistant: request.response?.response.getMarkdown() ?? '',
			})) : undefined,
		};
	} finally {
		reference.dispose();
	}
}

async function observeLocalACP(accessor: ServicesAccessor) {
	const environment = accessor.get(IWorkbenchEnvironmentService);
	const chat = accessor.get(IChatService);
	const model = accessor.get(IChatWidgetService).lastFocusedWidget?.viewModel?.model;
	const resource = model?.sessionResource;
	if (!isLocalACPAllowed(accessor, environment) || environment.remoteAuthority ||
		!model || resource?.scheme !== 'vscode-chat-session' || resource.authority !== 'local') {
		throw new Error('Expected a local chat in a development window.');
	}

	const observations = new DisposableStore();
	const responses = new Set<string>();
	const counts = { responses: 0, liveMarkdownChanges: 0, completed: 0 };
	try {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('Local chat observation timed out.')), 30000);
			observations.add({ dispose: () => clearTimeout(timer) });
			observations.add(model.onDidChange(event => {
				const response = event.kind === 'addRequest' ? event.request.response :
					event.kind === 'addResponse' ? event.response : undefined;
				if (!response || responses.has(response.id)) {
					return;
				}
				responses.add(response.id);
				counts.responses++;
				let length = 0;
				const listener = observations.add(response.onDidChange(() => {
					const nextLength = response.response.getMarkdown().length;
					if (!response.isComplete && nextLength > length) {
						counts.liveMarkdownChanges++;
					}
					length = nextLength;
					if (response.isComplete) {
						listener.dispose();
						if (response.isCanceled || response.result?.errorDetails) {
							reject(new Error('Observed turn did not complete successfully.'));
							return;
						}
						if (++counts.completed === 2) {
							resolve();
						}
					}
				}));
			}));
		});
		const listed = (await chat.getLocalSessionHistory()).some(
			entry => entry.sessionResource.toString() === resource.toString());
		return { ...counts, listed };
	} finally {
		observations.dispose();
	}
}

class InspectChatModelAction extends Action2 {
	static readonly ID = 'workbench.action.chat.inspectChatModel';

	constructor() {
		super({
			id: InspectChatModelAction.ID,
			title: localize2('workbench.action.chat.inspectChatModel.label', "Inspect Chat Model"),
			icon: Codicon.inspect,
			category: Categories.Developer,
			f1: true,
			precondition: ChatContextKeys.enabled
		});
	}

	override async run(accessor: ServicesAccessor, ...args: unknown[]) {
		if (args[0] === 'local-acp-follow-model') {
			const environment = accessor.get(IWorkbenchEnvironmentService);
			return !environment.remoteAuthority && isLocalACPAllowed(accessor, environment)
				? { version: 1, embeddedContext: true, multiRoot: true, modelSync: true }
				: undefined;
		}
		if (args[0] === 'local-acp-session') {
			return runLocalACP(accessor, args.slice(1));
		}
		if (args[0] === 'local-acp-validate-model' && typeof args[1] === 'string' && typeof args[2] === 'string') {
			if (args[3] === 'context-v2' || args[3] === 'workspace-v2') {
				return (await validateLocalACPModel(accessor, args[1], args[2])) !== undefined;
			}
			if (args[3] === 'list') {
				return listLocalACPModels(accessor, args[2]);
			}
			return validateLocalACPModel(accessor, args[1], args[2]);
		}
		if (args[0] === 'local-acp-catalog' && typeof args[1] === 'string' &&
			(typeof args[2] === 'string' || args[2] === undefined) && typeof args[3] === 'number') {
			return readLocalACPCatalog(accessor, args[1], args[2], args[3], args[4] === true, args[5]);
		}
		if (args[0] === 'local-acp-fixture-response' && typeof args[1] === 'string' && typeof args[2] === 'string') {
			return readLocalACPFixtureResponse(accessor, args[1], args[2]);
		}
		if (args[0] === 'local-acp-inspect-persisted' && typeof args[1] === 'string') {
			return inspectPersistedLocalACP(accessor, args[1], args[2] === true);
		}
		if (args[0] === 'local-acp-observe-two-turns') {
			return observeLocalACP(accessor);
		}
		const chatWidgetService = accessor.get(IChatWidgetService);
		const editorService = accessor.get(IEditorService);
		const widget = chatWidgetService.lastFocusedWidget;

		if (!widget?.viewModel) {
			return;
		}

		const model = widget.viewModel.model;
		const modelData = model.toJSON();

		// Build markdown output with latest response at the top
		let output = '# Chat Model Inspection\n\n';

		// Show latest response first if it exists
		const requests = modelData.requests;
		if (requests && requests.length > 0) {
			const latestRequest = requests[requests.length - 1];
			if (latestRequest.response) {
				output += '## Latest Response\n\n';
				output += '```json\n' + JSON.stringify(latestRequest.response, uriReplacer, 2) + '\n```\n\n';
			}
		}

		// Show full model data
		output += '## Full Chat Model\n\n';
		output += '```json\n' + JSON.stringify(modelData, uriReplacer, 2) + '\n```\n';

		await editorService.openEditor({
			resource: undefined,
			contents: output,
			languageId: 'markdown',
			options: {
				pinned: true
			}
		});
		return undefined;
	}
}

class InspectChatModelReferencesAction extends Action2 {
	static readonly ID = 'workbench.action.chat.inspectChatModelReferences';

	constructor() {
		super({
			id: InspectChatModelReferencesAction.ID,
			title: localize2('workbench.action.chat.inspectChatModelReferences.label', "Inspect Chat Model References"),
			icon: Codicon.inspect,
			category: Categories.Developer,
			f1: true,
			precondition: ChatContextKeys.enabled
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const instantiationService = accessor.get(IInstantiationService);
		const editorService = accessor.get(IEditorService);

		await editorService.openEditor({
			resource: undefined,
			contents: instantiationService.invokeFunction(formatChatModelReferenceInspection),
			languageId: 'markdown',
			options: {
				pinned: true
			}
		});
	}
}

function subscriptionKindLabel(kind: StateComponents): string {
	switch (kind) {
		case StateComponents.Root: return 'root';
		case StateComponents.Session: return 'session';
		case StateComponents.Terminal: return 'terminal';
		case StateComponents.Changeset: return 'changeset';
		default: return `unknown(${kind})`;
	}
}

/** Escape a value so it is safe to embed in a markdown table cell. */
function escapeMarkdownTableCell(value: string): string {
	return value.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|');
}

function formatConnectionSubscriptions(label: string, details: string, connection: IAgentConnection | undefined): string {
	let output = `## ${label}\n\n`;
	output += `- ${details}\n`;

	if (!connection) {
		output += '- Not connected.\n\n';
		return output;
	}

	const root = connection.rootState.value;
	if (root === undefined) {
		output += '- Root state: pending (no snapshot yet)\n';
	} else if (root instanceof Error) {
		output += `- Root state: error (${root.message})\n`;
	} else {
		const agents = root.agents?.map(a => a.displayName).join(', ') || 'none';
		output += `- Root state: agents=[${agents}], activeSessions=${root.activeSessions ?? 0}, terminals=${root.terminals?.length ?? 0}\n`;
	}

	const subscriptions = connection.getActiveSubscriptions();
	output += `- Active subscriptions: ${subscriptions.length}\n\n`;

	if (subscriptions.length) {
		const sorted = [...subscriptions].sort((a, b) => a.resource.toString().localeCompare(b.resource.toString()));
		output += '| Resource | Kind | Refs | Holders | Status |\n';
		output += '| --- | --- | --- | --- | --- |\n';
		for (const subscription of sorted) {
			const holders = subscription.holders.length
				? subscription.holders.map(h => h.count > 1 ? `${h.owner} (${h.count})` : h.owner).join(', ')
				: '(none)';
			const cells = [
				subscription.resource.toString(),
				subscriptionKindLabel(subscription.kind),
				String(subscription.refCount),
				holders,
				subscription.status,
			].map(escapeMarkdownTableCell);
			output += `| ${cells.join(' | ')} |\n`;
		}
		output += '\n';
	}

	return output;
}

function formatAgentHostSubscriptionsInspection(accessor: ServicesAccessor): string {
	const connectionsService = accessor.get(IAgentHostConnectionsService);

	const connections = connectionsService.connections;
	const remoteCount = connections.filter(c => !c.isAmbient).length;

	let output = '# Agent Host Subscriptions\n\n';
	output += `- Connections: ${connections.length} (1 ambient, ${remoteCount} remote)\n`;
	output += 'Lists every resource each connected agent host is currently subscribed to. The always-live root state is summarized separately from the per-resource subscription table.\n\n';

	for (const info of connections) {
		const heading = info.isAmbient ? 'Ambient agent host' : `Remote: ${info.name}`;
		const details = [
			...(info.address ? [`address: ${info.address}`] : []),
			`clientId: ${info.connection?.clientId || '(none)'}`,
		].join(' · ');
		output += formatConnectionSubscriptions(heading, details, info.connection);
	}

	return output;
}

class InspectAgentHostSubscriptionsAction extends Action2 {
	static readonly ID = 'workbench.action.chat.inspectAgentHostSubscriptions';

	constructor() {
		super({
			id: InspectAgentHostSubscriptionsAction.ID,
			title: localize2('workbench.action.chat.inspectAgentHostSubscriptions.label', "Inspect Agent Host Subscriptions"),
			icon: Codicon.inspect,
			category: Categories.Developer,
			f1: true,
			precondition: ChatContextKeys.enabled
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const instantiationService = accessor.get(IInstantiationService);
		const editorService = accessor.get(IEditorService);

		await editorService.openEditor({
			resource: undefined,
			contents: instantiationService.invokeFunction(formatAgentHostSubscriptionsInspection),
			languageId: 'markdown',
			options: {
				pinned: true
			}
		});
	}
}

class ResetChatPermissionWarningDialogsAction extends Action2 {
	static readonly ID = 'workbench.action.chat.resetPermissionWarningDialogs';

	constructor() {
		super({
			id: ResetChatPermissionWarningDialogsAction.ID,
			title: localize2('workbench.action.chat.resetPermissionWarningDialogs.label', "Reset Permission Warning Dialogs (Autopilot, Bypass Approvals)"),
			category: Categories.Developer,
			f1: true,
			precondition: ChatContextKeys.enabled
		});
	}

	override run(accessor: ServicesAccessor): void {
		const storageService = accessor.get(IStorageService);
		storageService.remove(AUTOPILOT_DONT_SHOW_AGAIN_KEY, StorageScope.PROFILE);
		storageService.remove(AUTO_APPROVE_DONT_SHOW_AGAIN_KEY, StorageScope.PROFILE);
		resetShownWarnings();
	}
}
