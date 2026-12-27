/**
 * Who @reply, @retell, @mr and @pr answer (gmCCommunicationSystem's last teller, last tellee and last @monarch and
 * @patron speakers), held for one character.
 *
 * - Only a player becomes the last teller, as in retail (HearDirectSpeech @ 005715a0): an NPC's tell must not take
 *   over /reply.
 * - The names belong to the character that heard or sent them: on another character they read as none, so a /reply
 *   cannot reach the previous character's friend. A reconnect to the same character keeps them.
 */
import { isTellableSelection } from '../../input/ActionDispatch.js';
import { isDreamWeave } from '../edition.js';

export type ReplyKind = 'reply' | 'monarch' | 'patron';

export class TellPartners {
  private owner: number | null = null;
  private teller = { name: '', guid: 0 };
  private tellee = '';
  private speaker = { monarch: '', patron: '' };

  /** `character`: the guid of the character being played. */
  constructor(private readonly character: () => number | null) {}

  private sync(): void {
    const now = this.character();
    if (now === this.owner) return;
    this.owner = now;
    this.teller = { name: '', guid: 0 };
    this.tellee = '';
    this.speaker = { monarch: '', patron: '' };
  }

  /** A tell arrived; `name` without its Olthoi suffix. */
  heard(name: string, guid: number): void {
    this.sync();
    if (isTellableSelection(guid)) this.teller = { name, guid };
  }

  /** The player sent a tell to `name`. */
  told(name: string): void { this.sync(); this.tellee = name; }

  /** `name` spoke on the @monarch or @patron channel. */
  spoke(kind: 'monarch' | 'patron', name: string): void { this.sync(); this.speaker[kind] = name; }

  /** Who a reply of this kind goes to; '' = nobody yet. */
  nameFor(kind: ReplyKind): string { this.sync(); return kind === 'reply' ? this.teller.name : this.speaker[kind]; }

  /** 0 = nobody has told this character anything. */
  get tellerGuid(): number { this.sync(); return this.teller.guid; }
  /** '' = none. */
  get tellerName(): string { this.sync(); return this.teller.name; }
  /** '' = none. */
  get telleeName(): string { this.sync(); return this.tellee; }

  /** ChatCommandContext.replyTellName: DreamWeave sends a reply as a /tell by name; null = answer by guid. */
  replyTellName(): string | null { return isDreamWeave() ? this.tellerName || null : null; }
}
