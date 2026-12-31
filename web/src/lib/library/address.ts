/** What is open stands in the address, so that Back, a reload and a link to oneself all work, and nothing has to be stored. */
export interface Open {
  /** Only for somebody with several libraries who looks at another one than the oldest. */
  library?: string;
  project?: string;
  sort?: string;
  find: string;
  file?: string;
}
const NAMES = ['library', 'project', 'sort', 'find', 'file'] as const;

export function openIn(search: string): Open {
  const query = new URLSearchParams(search);
  const { find = '', ...rest } = Object.fromEntries(NAMES.flatMap((name) => (query.get(name) ? [[name, query.get(name)!]] : []))) as Partial<Open>;
  return { ...rest, find };
}
export function addressOf(open: Open): string {
  const query = new URLSearchParams(NAMES.flatMap((name) => (open[name] ? [[name, open[name]]] : [])));
  return `/library${query.size ? `?${query.toString()}` : ''}`;
}
