/**
 * DreamWeave: /resetui puts every window back at its default place and size, as the Options page's window layout reset
 * does. A client command: nothing is sent to the server as chat.
 */
import { CHAT_TYPE_DEFAULT, type CommandEntry } from '../../../chat/commands/CommandSystem.ts';

export const RESET_UI_COMMAND = 'resetui';
export const RESET_UI_DONE = 'Window layout reset.';
const DESCRIPTION = 'Puts every window back at its default place and size';

export function registerResetUiCommand<C>(
  table: { register(entry: CommandEntry<C>): void }, reset: () => void,
): void {
  const entry: CommandEntry<C> & { description: string } = {
    name: RESET_UI_COMMAND,
    help: null,
    description: DESCRIPTION,
    handler: (run) => {
      reset();
      run.reply(RESET_UI_DONE, CHAT_TYPE_DEFAULT); // a plain confirmation: the command type prints red
      return true;
    },
  };
  table.register(entry);
}
