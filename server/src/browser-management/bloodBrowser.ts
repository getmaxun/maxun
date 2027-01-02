import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

export type ExecutableCheck = (filePath: string) => boolean;

export function isExecutableFile(
	filePath: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	try {
		const info = statSync(filePath);
		if (!info.isFile()) return false;
		if (platform !== 'win32') {
			accessSync(filePath, constants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

export function resolveBloodBrowserExecutable(
	env: NodeJS.ProcessEnv = process.env,
	isExecutable: ExecutableCheck = isExecutableFile,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const configured = env.BLOOD_BROWSER_PATH?.trim();
	if (configured && isExecutable(configured)) {
		return configured;
	}

	const pathImpl = platform === 'win32' ? path.win32 : path.posix;
	const binaryName = platform === 'win32' ? 'blood-browser.exe' : 'blood-browser';
	const directories = (env.PATH ?? '').split(pathImpl.delimiter).filter(Boolean);

	for (const directory of directories) {
		const candidate = pathImpl.join(directory, binaryName);
		if (isExecutable(candidate)) {
			return candidate;
		}
	}

	return undefined;
}
