// A teammate's to-do list in a conversation: what its last call of the todo tool says. Nothing else stores it.
import type { Part } from './types';

export interface Todo {
  content: string;
  status: (typeof STATUSES)[number];
}
export const STATUSES = ['pending', 'in_progress', 'completed'] as const;
const MAX_ITEMS = 50;
const MARK: Record<Todo['status'], string> = { pending: '[ ]', in_progress: '[>]', completed: '[x]' };

export function todosFrom(args: any): Todo[] {
  if (!Array.isArray(args?.todos)) throw new Error('"todos" must be the whole list, as an array.');
  if (args.todos.length > MAX_ITEMS) throw new Error(`A list may have ${MAX_ITEMS} items at most.`);
  return args.todos.map((t: any, i: number) => {
    const content = String(t?.content ?? '').replace(/\s+/g, ' ').trim();
    if (!content) throw new Error(`Item ${i + 1} has no "content".`);
    if (!STATUSES.includes(t.status)) throw new Error(`Item ${i + 1} needs a "status": ${STATUSES.join(', ')}.`);
    return { content: content.slice(0, 300), status: t.status };
  });
}

export const progress = (list: Todo[]) => `${list.filter((t) => t.status === 'completed').length} of ${list.length} done`;

/** The list as these parts leave it, for a model that is no longer shown them. Empty when nothing on it is open. */
export function openTodos(parts: Part[]): string {
  const call = parts.findLast((p) => p.type === 'tool' && p.name === 'todo' && p.status === 'done');
  const list = call?.type === 'tool' ? todosFrom(JSON.parse(call.args)) : [];
  if (list.every((t) => t.status === 'completed')) return '';
  return `Your to-do list at that point:\n${list.map((t) => `${MARK[t.status]} ${t.content}`).join('\n')}`;
}
