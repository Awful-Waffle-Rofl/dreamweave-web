/**
 * DreamWeave chat command suggestions: the client's own commands as suggestion rows.
 *
 * The rows come from the live command table (CommandSystem.entries()), so whatever table the era runs (the end-of-retail
 * table plus the Turbine chat commands, or the 1999 list) is what is offered. Help text is the retail Help* summary
 * (RetailHelpTexts.ts), one line of it.
 */
import { retailHelp, HelpType } from '../../chat/commands/RetailHelpTexts.js';
import { oneLine, type SuggestCommand } from '../ui/chatCommandSuggest.js';

/** The part of a command-table entry this needs (CommandEntry<C> without the context type). */
export interface ClientCommandEntry {
  readonly name: string;
  readonly handler: unknown;
  readonly help: string | null;
  /** A DreamWeave command's own description (retail's come from `help`). */
  readonly description?: string;
}

const MAX_DESCRIPTION = 110;

/**
 * Split a retail summary line ("@squelch [-account] <name> - Squelches ...") into the argument hint and the
 * description. The hint is whatever follows the command word before " - "; with no " - " the whole line is the
 * description.
 */
export function splitHelpLine(name: string, line: string): { usage: string; description: string } {
  const trimmed = line.trim();
  const dash = trimmed.indexOf(' - ');
  if (dash < 0) return { usage: '', description: trimmed };
  const head = trimmed.slice(0, dash).replace(/^[@/]/, '');
  const description = trimmed.slice(dash + 3).trim();
  const sp = head.search(/\s/);
  const word = sp < 0 ? head : head.slice(0, sp);
  if (word.toLowerCase() !== name.toLowerCase()) return { usage: '', description };
  return { usage: sp < 0 ? '' : head.slice(sp).trim(), description };
}

/**
 * The suggestion rows for a command table. Help-only group entries (no handler) are skipped: typing one falls through
 * to the channel and server paths, so they are not commands the client runs.
 */
export function clientSuggestCommands(entries: readonly ClientCommandEntry[]): SuggestCommand[] {
  const out: SuggestCommand[] = [];
  for (const e of entries) {
    if (!e.name || !e.handler) continue;
    let usage = '';
    let description = oneLine(e.description ?? '', MAX_DESCRIPTION);
    if (e.help) {
      const summary = retailHelp(e.help, HelpType.Summary, e.name, '');
      if (summary) {
        const parts = splitHelpLine(e.name, oneLine(summary, 400));
        usage = oneLine(parts.usage, 60);
        description = oneLine(parts.description, MAX_DESCRIPTION);
      }
    }
    out.push({ name: e.name, usage, description, source: 'client' });
  }
  return out;
}
