import type { CombatTextEvent, CombatTextKind } from './types.js';

/**
 * Chat types that can carry combat lines: Broadcast 0, Combat 6, Magic 7, CombatEnemy 0x15, CombatSelf 0x16
 * (shared enums/ChatMessageType.ts).
 */
export const COMBAT_CHAT_TYPES: ReadonlySet<number> = new Set([0, 6, 7, 0x15, 0x16]);

// Patterns are pinned to ACE's format strings (origin/master a1bdf20a6); each row id (A1..F1) names the source.
// Amounts accept thousands commas (":N0" in WardEffect and the class-ability DoT line).
const NUM = '([\\d,]+)';
const PREFIX = '((?:(?:Critical hit|Overpower|Sneak Attack|Recklessness)! )*)';
const AUG_AVOID = '(?: Your (?:critical hit was avoided with their augmentation|augmentation allows you to avoid a critical hit)!)';
const WARD = '(?: \\(Ward: [\\d,]+ remaining\\)| \\(Ward shattered\\))';
const TAIL = `(?:${AUG_AVOID}|${WARD})*`;

interface Rule {
  re: RegExp;
  build: (m: RegExpExecArray) => CombatTextEvent | null;
}

const num = (s: string): number => Number(s.replace(/,/g, ''));
const isCrit = (prefix: string): boolean => prefix.includes('Critical hit! ');

function ev(over: 'self' | 'named', name: string | null, amount: string, kind: CombatTextKind, crit: boolean, small: boolean): CombatTextEvent {
  return { over, name, amount: num(amount), kind, crit, small };
}

const RULES: Rule[] = [
  // A1: "You {verb} {target} for {n} points with {spell}." (SpellProjectile.cs:1783)
  { re: new RegExp(`^${PREFIX}You \\w+ (.+) for ${NUM} points with (.+?)\\.${TAIL}$`),
    build: (m) => ev('named', m[2], m[3], 'damage', isCrit(m[1]), false) },
  // A2: "{source} {verbs} you for {n} points with {spell}." (SpellProjectile.cs:1808)
  { re: new RegExp(`^${PREFIX}(.+) \\w+ you for ${NUM} points with (.+?)\\.${TAIL}$`),
    build: (m) => ev('self', null, m[3], 'damage', isCrit(m[1]), false) },
  // A3: "With {spell} you drain {n} points of health from {target}." (SpellProjectile.cs:1789, WorldObject_Magic.cs:977)
  { re: new RegExp(`^With (.+) you drain ${NUM} points of health from (.+?)\\.${WARD}?$`),
    build: (m) => ev('named', m[3], m[2], 'damage', false, false) },
  // A4: "{caster} casts {spell} and drains {n} points of your health." (SpellProjectile.cs:1813, WorldObject_Magic.cs:1004)
  { re: new RegExp(`^(.+) casts (.+) and drains ${NUM} points of your health\\.$`),
    build: (m) => ev('self', null, m[3], 'damage', false, false) },
  // B1: "{target} resists your spell" (WorldObject_Magic.cs:241)
  { re: /^(.+) resists your spell$/,
    build: (m) => ev('named', m[1], '0', 'resist', false, true) },
  // C1: "You cast {spell} and {restore|drain} {n} points of your health." (WorldObject_Magic.cs:983)
  { re: new RegExp(`^You cast (.+) and (restore|drain) ${NUM} points of your health\\.${WARD}?$`),
    build: (m) => ev('self', null, m[3], m[2] === 'restore' ? 'heal' : 'damage', false, false) },
  // C2: "{caster} casts {spell} and restores {n} points of your health." (WorldObject_Magic.cs:1001)
  { re: new RegExp(`^(.+) casts (.+) and restores ${NUM} points of your health\\.$`),
    build: (m) => ev('self', null, m[3], 'heal', false, false) },
  // C4/C5/C6: "You {gain|lose} {n} points of health due to ..." (WorldObject_Magic.cs:2089, 2131, 2133, 2122, 2120)
  { re: new RegExp(`^You (gain|lose) ${NUM} points of health due to (.+)$`),
    build: (m) => {
      const rest = m[3];
      if (rest.startsWith('casting ')) {
        // C5 "due to casting X on Y" is a gain by the caster; C7 the same form with "lose" is a self-paid cost.
        return m[1] === 'gain' ? ev('self', null, m[2], 'heal', false, false) : null;
      }
      // C4/C6 "due to {caster} casting X on Y"
      if (!/^.+ casting .+ on .+$/.test(rest)) return null;
      return ev('self', null, m[2], m[1] === 'gain' ? 'heal' : 'damage', false, false);
    } },
  // C8: "You cast {spell} on yourself and lose {n} points of {vital} and also gain {n} points of health" (WorldObject_Magic.cs:2113)
  { re: new RegExp(`^You cast (.+) on yourself and lose ${NUM} points of \\w+ and also gain ${NUM} points of health$`),
    build: (m) => ev('self', null, m[3], 'heal', false, false) },
  // D1: "You [expertly ]heal yourself for {n} Health points.{uses}" (Healer.cs:294); other targets and vitals are ignored
  { re: new RegExp(`^You (expertly )?heal yourself for ${NUM} Health points\\.(?: Your .+)?$`),
    build: (m) => ev('self', null, m[2], 'heal', m[1] !== undefined, false) },
  // D2: "{healer} heals you for {n} Health points." (Healer.cs:299)
  { re: new RegExp(`^(.+) heals you for ${NUM} Health points\\.$`),
    build: (m) => ev('self', null, m[2], 'heal', false, false) },
  // E1: "You receive {n} points of periodic {healing|harm}." (EnchantmentManager.cs:1726)
  { re: new RegExp(`^You receive ${NUM} points of periodic (healing|harm)\\.$`),
    build: (m) => ev('self', null, m[1], m[2] === 'healing' ? 'heal' : 'damage', false, true) },
  // E2: "You receive {n} points of periodic [nether ]damage." (Player_Combat.cs:723)
  { re: new RegExp(`^You receive ${NUM} points of periodic (?:nether )?damage\\.$`),
    build: (m) => ev('self', null, m[1], 'damage', false, true) },
  // E3: "You {verb} {target} for {n} points of periodic nether damage!" (Monster_Combat.cs:484)
  { re: new RegExp(`^You \\w+ (.+) for ${NUM} points of periodic nether damage!$`),
    build: (m) => ev('named', m[1], m[2], 'damage', false, true) },
  // E4: "With Surge of Affliction you {verb} {n} points of health from {target}!" (Monster_Combat.cs:489)
  { re: new RegExp(`^With Surge of Affliction you \\w+ ${NUM} points of health from (.+)!$`),
    build: (m) => ev('named', m[2], m[1], 'damage', false, true) },
  // E5: "You bleed {target} for {n} points of periodic health damage!" (Monster_Combat.cs:498)
  { re: new RegExp(`^You bleed (.+) for ${NUM} points of periodic health damage!$`),
    build: (m) => ev('named', m[1], m[2], 'damage', false, true) },
  // E6: "Your acid deals {n} points of periodic damage to {target}!" (Player_ClassAbilityBuffs.cs:1256); must precede F1
  { re: new RegExp(`^Your acid deals ${NUM} points of periodic damage to (.+)!$`),
    build: (m) => ev('named', m[2], m[1], 'damage', false, true) },
  // F1: "{prefixes}{echo} deals {n} points of [{type} ]damage to {target}!{suffix}" (HuntersEchoMath.cs:456)
  { re: new RegExp(`^${PREFIX}(.+?) deals ${NUM} points of (?:\\w+ )?damage to (.+?)!${AUG_AVOID}?$`),
    build: (m) => ev('named', m[4], m[3], 'damage', isCrit(m[1]), false) },
];

export function parseCombatChatLine(text: string, chatType: number): CombatTextEvent | null {
  if (!COMBAT_CHAT_TYPES.has(chatType)) return null;
  for (const rule of RULES) {
    const m = rule.re.exec(text);
    if (m) return rule.build(m);
  }
  return null;
}
