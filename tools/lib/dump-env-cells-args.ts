/** The arguments of tools/dump-env-cells.ts: a landblock (required) and, both or neither, the standing point x y. Returns an error text for anything else. */
export function parseDumpEnvCellsArgs(args: readonly string[]): { lb: number; px: number | null; py: number | null } | string {
  const raw = args[0];
  if (raw === undefined || raw.trim() === '') return 'missing landblock';
  const lb = Number(raw);
  if (!Number.isInteger(lb) || lb < 0 || lb > 0xffff) return `bad landblock "${raw}"`;
  if (args.length > 3) return 'too many arguments';
  if ((args[1] === undefined) !== (args[2] === undefined)) return 'give both x and y, or neither';
  if (args[1] === undefined) return { lb, px: null, py: null };
  if (args[1].trim() === '' || args[2]!.trim() === '') return 'empty x or y';
  const px = Number(args[1]), py = Number(args[2]);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return `bad x y "${args[1]}" "${args[2]}"`;
  return { lb, px, py };
}
