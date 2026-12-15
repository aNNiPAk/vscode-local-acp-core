/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

function samePath(left, right) {
	return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export default function activate(pi) {
	pi.registerCommand('vscode-pi-edit-handshake-v2', { handler: async () => { } });
	pi.on('tool_call', async (event, ctx) => {
		if (event.toolName.startsWith('vscode_')) {
			return;
		}
		if (!['read', 'edit', 'write'].includes(event.toolName) || typeof event.input.path !== 'string') {
			return { block: true, reason: 'This Pi fixture only enables workspace file tools.' };
		}
		const requested = resolve(ctx.cwd, event.input.path);
		try {
			const workspace = await realpath(ctx.cwd);
			const skill = event.toolName === 'read' && JSON.parse(process.env.VSCODE_PI_SKILL_FILES || '[]').some(path => samePath(path, requested));
			if (!skill && !isInside(workspace, requested)) {
				return { block: true, reason: 'Pi file tools are restricted to the selected workspace.' };
			}
			let stat;
			try {
				stat = await lstat(requested);
			} catch (error) {
				if (event.toolName !== 'write' || error?.code !== 'ENOENT') {
					throw error;
				}
				const parent = await realpath(dirname(requested));
				if (!isInside(workspace, parent)) {
					return { block: true, reason: 'New files must stay inside the selected workspace.' };
				}
				const parentStat = await lstat(parent);
				if (!parentStat.isDirectory()) {
					return { block: true, reason: 'New file parent must be an ordinary workspace directory.' };
				}
				stat = undefined;
			}
			if (stat) {
				const actual = await realpath(requested);
				if (!stat.isFile() || stat.isSymbolicLink() || !samePath(actual, requested) || (event.toolName !== 'read' && stat.nlink !== 1)) {
					return { block: true, reason: 'Pi file tools require ordinary files inside the selected workspace.' };
				}
			} else if (event.toolName !== 'write') {
				return { block: true, reason: 'Only Pi write can create a new workspace file.' };
			}
		} catch {
			return { block: true, reason: 'The workspace file is unavailable.' };
		}
		const allowed = ctx.mode === 'rpc' && await ctx.ui.confirm(
			'vscode-pi-edit-start-v1',
			JSON.stringify({ toolCallId: event.toolCallId, toolName: event.toolName, path: requested }),
			{ timeout: 105000 },
		);
		if (!allowed) {
			return { block: true, reason: 'VS Code denied the operation, timed out or could not prepare the file.' };
		}
	});
}

function isInside(root, target) {
	const path = relative(root, target);
	return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}
