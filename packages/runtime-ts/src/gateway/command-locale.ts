export function commandLocaleCode(value: string): string {
  const tag = value.split('.')[0].split('@')[0].toLowerCase().replaceAll('_', '-'), parts = tag.split('-'), base = parts[0];
  if (base === 'zh') return parts.some(part => ['tw', 'hk', 'mo', 'hant'].includes(part)) ? 'zh-TW' : 'zh-CN'; return base === 'pt' ? 'pt-BR' : base;
}
