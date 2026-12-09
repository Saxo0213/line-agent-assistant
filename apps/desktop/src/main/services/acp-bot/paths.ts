import { stat } from 'node:fs/promises';

export type AcpBotPathProblem = 'COMMAND_NOT_FOUND' | 'CWD_NOT_FOUND';

/** The command must be a file and the working folder must be a folder. The schema checks the form; this check reads the disk. */
export async function checkAcpBotPaths(input: { command: string; cwd: string }): Promise<AcpBotPathProblem | null> {
  const command = await stat(input.command).catch(() => null);
  if (!command?.isFile()) return 'COMMAND_NOT_FOUND';
  const cwd = await stat(input.cwd).catch(() => null);
  if (!cwd?.isDirectory()) return 'CWD_NOT_FOUND';
  return null;
}

export const ACP_BOT_PATH_PROBLEM_TEXT: Readonly<Record<AcpBotPathProblem, string>> = {
  COMMAND_NOT_FOUND: '找不到執行檔，或它不是檔案。',
  CWD_NOT_FOUND: '找不到工作資料夾，或它不是資料夾。',
};
