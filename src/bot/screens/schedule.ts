import { InlineKeyboard } from 'grammy';
import type { SourceCard } from '../../db/repos/subscriptions.ts';
import { t, type Lang } from '../i18n/index.ts';
import { backKeyboard } from '../keyboards.ts';
import { CHIPS, esc, platformIcon, rangeLabel, s7FilterRows, s7PagerRow, S7_DIVIDER } from '../texts.ts';
import { PAGE_SIZE } from './my-sources.ts';

/** S16 cadence choices in minutes; `null` (sent as 0) is the 08:00/20:00 default of §4.3. */
export const SCHEDULE_OPTIONS: readonly number[] = [15, 30, 60, 180, 360, 720, 1440];

/** Rich message body (Bot API 10.3) plus the only keyboard: Back. */
export interface ScheduleView {
  html: string;
  keyboard: InlineKeyboard;
}

export function cadenceValue(minutes: number, lang: Lang = 'en'): string {
  return minutes % 60 === 0 ? t(lang, 'unit.hours', { n: minutes / 60 }) : t(lang, 'unit.minutes', { n: minutes });
}

export function cadenceLabel(minutes: number | null, lang: Lang = 'en'): string {
  return minutes === null ? t(lang, 'schedule.default') : t(lang, 'schedule.every', { value: cadenceValue(minutes, lang) });
}

/**
 * The list: one card per source carrying its cadence, then the bulk row and the pager. It is a rich
 * message for the same reason My Sources is one — a chip, a linked name and a rule per source read as
 * the list they are, where a wall of keyboard rows only reads as a wall.
 */
export function scheduleListView(params: { cards: SourceCard[]; offset: number; total: number; page: number; platforms?: string[]; active?: string | null; lang?: Lang }): ScheduleView {
  const lang = params.lang ?? 'en';
  const pages = Math.max(1, Math.ceil(params.total / PAGE_SIZE));
  const shown = params.total === 0 ? t(lang, 'schedule.empty') : rangeLabel(params.offset, params.cards.length, params.total, lang);

  const parts = [`<p><b>${esc(t(lang, 'schedule.title'))}</b><br/>${shown}${params.total === 0 ? '' : `<br/><i>${esc(t(lang, 'schedule.hint'))}</i>`}</p>`];
  for (const card of params.cards) {
    parts.push(
      S7_DIVIDER,
      `<p>${platformIcon(card.platform)} <b><a href="${esc(card.canonical_url)}">${esc(card.title ?? `#${card.source_id}`)}</a></b> | ${esc(CHIPS[card.platform] ?? card.platform)}<br/>${esc(t(lang, 'schedule.current', { cadence: cadenceLabel(card.interval_minutes, lang) }))}</p>`,
      `<tg-button-row align="left"><tg-button type="callback_data" data="src:sched:${card.source_id}">🕒 ${esc(cadenceLabel(card.interval_minutes, lang))}</tg-button></tg-button-row>`,
    );
  }
  const filters = s7FilterRows(params.platforms ?? [], params.active ?? null, lang, 'sched:filter:');
  if (filters.length > 0) parts.push(S7_DIVIDER, ...filters);
  // One bulk row, then the pager: every source at once is a single tap away.
  if (params.total > 0) {
    parts.push(S7_DIVIDER, `<tg-button-row align="left"><tg-button type="callback_data" data="sched:all">${esc(t(lang, 'schedule.allSources'))}</tg-button></tg-button-row>`);
  }
  const pager = s7PagerRow(params.page, pages, 'sched:page:');
  if (pager !== null) parts.push(pager);

  return { html: parts.join(''), keyboard: backKeyboard(lang) };
}

/** The picker: default first, then each interval; the active one is marked. `null` means all sources. */
export function schedulePickerView(card: SourceCard | null, lang: Lang = 'en'): ScheduleView {
  const header = card
    ? `<p><b>${esc(t(lang, 'schedule.title'))}</b><br/>${platformIcon(card.platform)} <b>${esc(card.title ?? `#${card.source_id}`)}</b><br/>${esc(t(lang, 'schedule.current', { cadence: cadenceLabel(card.interval_minutes, lang) }))}</p>`
    : `<p><b>${esc(t(lang, 'schedule.allTitle'))}</b><br/>${esc(t(lang, 'schedule.allHint'))}</p>`;

  const parts = [header, S7_DIVIDER, `<p>${esc(t(lang, 'schedule.pickerHint'))}</p>`];
  const mark = (active: boolean): string => (active ? '✅ ' : '');
  const target = card === null ? 'sched:setall' : `sched:set:${card.source_id}`;
  parts.push(`<tg-button-row align="left"><tg-button type="callback_data" data="${target}:0">${mark(card?.interval_minutes === null)}${esc(t(lang, 'schedule.defaultOption'))}</tg-button></tg-button-row>`);
  for (const minutes of SCHEDULE_OPTIONS) {
    parts.push(`<tg-button-row align="left"><tg-button type="callback_data" data="${target}:${minutes}">${mark(card?.interval_minutes === minutes)}${esc(t(lang, 'schedule.setEvery', { value: cadenceValue(minutes, lang) }))}</tg-button></tg-button-row>`);
  }
  parts.push(S7_DIVIDER, `<p><i>${esc(t(lang, 'schedule.shared'))}</i></p>`);

  return { html: parts.join(''), keyboard: new InlineKeyboard().text(t(lang, 'btn.back'), 'menu:schedule') };
}