/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { readFileSync } from 'node:fs';

const handshake = 'vscode-agent-host-tool-call-v1';

export default function activate(pi) {
	const path = process.env.VSCODE_PI_CLIENT_TOOLS_FILE;
	if (!path) {
		return;
	}
	const { tools } = JSON.parse(readFileSync(path, 'utf8'));
	for (const tool of tools ?? []) {
		pi.registerTool({
			name: tool.piName,
			label: tool.title || tool.name,
			description: tool.description || `VS Code client tool ${tool.name}`,
			parameters: tool.inputSchema ?? { type: 'object', properties: {} },
			async execute(toolCallId, params, _signal, _onUpdate, ctx) {
				const request = JSON.stringify({ toolCallId, toolName: tool.name, input: params });
				const result = await ctx.ui.input(handshake, request, { timeout: 180000 });
				if (!result) {
					throw new Error(`VS Code did not complete client tool ${tool.name}`);
				}
				const parsed = JSON.parse(result);
				if (!parsed.success) {
					throw new Error(parsed.error?.message || parsed.pastTenseMessage || `VS Code client tool ${tool.name} failed`);
				}
				const text = JSON.stringify({
					pastTenseMessage: parsed.pastTenseMessage,
					content: parsed.content,
					structuredContent: parsed.structuredContent,
				});
				return { content: [{ type: 'text', text }], details: parsed.structuredContent };
			},
		});
	}
}
