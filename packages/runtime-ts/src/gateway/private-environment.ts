import { join } from 'node:path';

/** Give a private gateway worker its profile home and the OS loader settings. */
export function privateWorkerEnvironment(home: string): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return { PATH: '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8' };
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS'].includes(key.toUpperCase())));
  const system = process.env.SystemRoot ?? process.env.WINDIR;
  if (!system) throw new Error('The private gateway worker requires the Windows system directory');
  return { ...environment, PATH: join(system, 'System32'), HOME: home, USERPROFILE: home, LANG: 'C.UTF-8' };
}
