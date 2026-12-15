/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { readFileSync, statSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface IPiAgentConfiguration {
	readonly executable: string;
	readonly entryPoint?: string;
	readonly extension: string;
	readonly sessionDirectory: string;
	readonly workspace?: string;
}

/** Load only an explicitly configured per-user installation. Never read workspace settings. */
export function resolvePiAgentConfiguration(env: NodeJS.ProcessEnv, extension: string, platform = process.platform): IPiAgentConfiguration | undefined {
	const cli = env['VSCODE_PI_CLI'];
	const legacyExtension = env['VSCODE_PI_EXTENSION'];
	const sessions = env['VSCODE_PI_SESSIONS'];
	if (cli || legacyExtension || sessions) {
		if (!cli || !legacyExtension || !sessions) {
			throw new Error('VSCODE_PI_CLI, VSCODE_PI_EXTENSION and VSCODE_PI_SESSIONS must be set together.');
		}
		return { executable: cli, extension: legacyExtension, sessionDirectory: sessions, workspace: env['VSCODE_PI_WORKSPACE'] || undefined };
	}
	if (platform !== 'win32') {
		return undefined;
	}
	const localAppData = env['LOCALAPPDATA'] || path.join(os.homedir(), 'AppData', 'Local');
	const configPath = path.join(localAppData, 'PiAgent', 'config.json');
	let contents: string;
	try {
		if (statSync(configPath).size > 16 * 1024) {
			throw new Error('Pi Agent configuration is too large.');
		}
		contents = readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
	const config = JSON.parse(contents) as { version?: unknown; enabled?: unknown; executable?: unknown; entryPoint?: unknown; sessionDirectory?: unknown };
	if (config.version !== 1 || typeof config.enabled !== 'boolean') {
		throw new Error('Unsupported Pi Agent configuration.');
	}
	if (!config.enabled) {
		return undefined;
	}
	if (typeof config.executable !== 'string' || !/^[a-zA-Z]:[\\/].*\.exe$/i.test(config.executable) ||
		typeof config.sessionDirectory !== 'string' || !/^[a-zA-Z]:[\\/]/.test(config.sessionDirectory)) {
		throw new Error('Pi Agent configuration requires absolute local executable and session paths.');
	}
	if (config.entryPoint !== undefined) {
		if (typeof config.entryPoint !== 'string' || !path.isAbsolute(config.entryPoint) || !['.js', '.cjs', '.mjs'].includes(path.extname(config.entryPoint).toLowerCase()) || path.basename(config.executable).toLowerCase() !== 'node.exe') {
			throw new Error('Invalid Pi Node.js entry point.');
		}
		return { executable: config.executable, extension, sessionDirectory: config.sessionDirectory, entryPoint: config.entryPoint };
	}
	return { executable: config.executable, extension, sessionDirectory: config.sessionDirectory };
}
