export const base = `${import.meta.env.BASE_URL.replace(/\/$/, '')}/`;

export function docUrl(id: string) {
  return `${base}docs/${id.replace(/\/index$/, '')}/`;
}

export const repository = 'https://github.com/git-hub-cc/NexusDesk';
