/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface PiRpcRecord {
	type: string;
	[key: string]: unknown;
}

export class PiRpcProcess {
	private readonly _child;
	private readonly _pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
	private _buffer = '';
	private _failure?: Error;
	readonly closed: Promise<void>;

	constructor(executable: string, args: string[], cwd: string, onEvent: (event: PiRpcRecord) => void, env?: NodeJS.ProcessEnv) {
		this._child = spawn(executable, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env: { ...process.env, ...env } } : {}) });
		this._child.stderr.resume();
		this._child.stdin.on('error', () => this._fail(new Error('Pi RPC input closed')));
		this._child.on('error', () => this._fail(new Error('Could not launch the Pi CLI')));
		this.closed = new Promise(resolve => this._child.once('close', () => {
			this._fail(new Error('Pi RPC process exited'));
			resolve();
		}));
		this._child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			this._buffer += chunk;
			let end: number;
			while ((end = this._buffer.indexOf('\n')) >= 0) {
				if (end > 8 * 1024 * 1024) {
					this.stop(new Error('Pi RPC line exceeds the size limit'));
					return;
				}
				const line = this._buffer.slice(0, end).trim();
				this._buffer = this._buffer.slice(end + 1);
				if (!line) {
					continue;
				}
				try {
					const event = JSON.parse(line) as PiRpcRecord;
					if (event.type === 'response' && typeof event.id === 'string') {
						const pending = this._pending.get(event.id);
						this._pending.delete(event.id);
						if (event.success === true) {
							pending?.resolve(event.data);
						} else {
							pending?.reject(new Error(`Pi RPC rejected ${String(event.command)}`));
						}
					} else {
						onEvent(event);
					}
				} catch {
					this.stop(new Error('Pi RPC produced an invalid JSONL record'));
					return;
				}
			}
			if (this._buffer.length > 8 * 1024 * 1024) {
				this.stop(new Error('Pi RPC line exceeds the size limit'));
			}
		});
	}

	request(type: string, payload: Record<string, unknown> = {}, timeoutMs = 15000): Promise<unknown> {
		if (this._failure) {
			return Promise.reject(this._failure);
		}
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this._pending.delete(id);
				reject(new Error(`Pi RPC timed out on ${type}`));
			}, timeoutMs);
			this._pending.set(id, {
				resolve: value => { clearTimeout(timer); resolve(value); },
				reject: error => { clearTimeout(timer); reject(error); },
			});
			this.send({ ...payload, id, type });
		});
	}

	send(record: PiRpcRecord): void {
		if (!this._failure) {
			this._child.stdin.write(JSON.stringify(record) + '\n');
		}
	}

	async dispose(): Promise<void> {
		this._child.stdin.end();
		const timer = setTimeout(() => this.stop(), 2000);
		try {
			await this.closed;
		} finally {
			clearTimeout(timer);
		}
	}

	stop(error = new Error('Pi RPC stopped')): void {
		this._fail(error);
		this._child.kill();
	}

	private _fail(error: Error): void {
		this._failure ??= error;
		for (const request of this._pending.values()) {
			request.reject(this._failure);
		}
		this._pending.clear();
	}
}
