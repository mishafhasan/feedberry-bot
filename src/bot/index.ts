import { Bot, type Context, type InlineKeyboard } from 'grammy';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { captureTopic, demoteChat, ensurePrivateChat } from '../db/repos/chats.ts';
import { ensureUser } from '../db/repos/users.ts';
import { log } from '../obs/log.ts';
import { statusText } from '../obs/status.ts';
import { cobaltEngine, type MediaEngine } from '../media/media-engine.ts';
import { ffmpegThumbnail, type Thumbnailer } from '../media/thumbnail.ts';
import type { TelegraphClient } from '../article/telegraph.ts';
import { trustedFetch, type Http } from '../platform/http.ts';
import { safeFetch } from '../platform/ssrf.ts';
import { TelegramSender } from '../telegram/api.ts';
import { handleCallback, handleFreeText, handleReplyMenu, handleSourceLink, mainMenu, openScheduleFor, openSettingsFor, openSourcesFor, startDownload, verifyAndStoreChat } from './callbacks.ts';
import { handleInlineQuery } from './inline.ts';
import { handleKeywordInput, openFilterFor } from './keywords.ts';
import { deny, gate, isAdmin } from './access.ts';
import { handleAdminInput, openAdminPanel } from './admin.ts';
import { getSession, resetSession, setSession } from './session.ts';
import { langFor } from './i18n/index.ts';
import { addSourceView } from './screens/add-source.ts';
import { supportedSitesView } from './screens/supported-sites.ts';
import { helpView, aboutView, languageView } from './screens/static-screens.ts';

export interface CreateBotOptions {
  cfg: Config;
  db: Db;
  /** Fake Bot API root for tests; unset in production. */
  apiRoot?: string;
  /** Stage-2 network; tests inject fixtures here. */
  http?: Http;
  /** Media engine (ADR-005); tests inject a fixture-backed fake. */
  media?: MediaEngine;
  /** Frame for a video that cannot be uploaded (R15); tests inject a stub. */
  thumbnail?: Thumbnailer;
  /** Telegra.ph publisher; tests inject a recorder. */
  telegraph?: TelegraphClient;
}

/** RSSHub and the Bluesky AppView are ours to call; anything else a user typed goes through SSRF checks. */
const TRUSTED_PREFIXES = ['https://public.api.bsky.app/'];

export function networkFor(cfg: Config): Http {
  return (url, opts) => (isTrusted(url, cfg) ? trustedFetch(url, opts) : safeFetch(url, opts));
}

export function createBot({ cfg, db, apiRoot, http, media, thumbnail, telegraph }: CreateBotOptions): Bot {
  const bot = new Bot(cfg.botToken, apiRoot ? { client: { apiRoot } } : undefined);
  const network: Http = http ?? networkFor(cfg);
  const deps = { cfg, db, http: network, media: media ?? cobaltEngine, thumbnail: thumbnail ?? ffmpegThumbnail, sender: new TelegramSender(bot.api), telegraph };

  // The allowlist gate sits in front of every handler: commands, text, callbacks and chat changes.
  bot.use(async (ctx, next) => {
    if (await gate(ctx, db, cfg)) await next();
  });

  // The slash-command list under Telegram's Menu button. Best effort: a failed call must not stop the bot.
  void bot.api
    .setMyCommands([
      { command: 'start', description: 'Start / Main Menu' },
      { command: 'addsource', description: 'Add a source' },
      { command: 'download', description: 'Download Mode' },
      { command: 'my_sources', description: 'My Sources' },
      { command: 'filter', description: 'Keyword filters' },
      { command: 'schedule', description: 'Check schedule' },
      { command: 'supported_sites', description: 'Supported Sites' },
      { command: 'language', description: 'Change Interface Language' },
      { command: 'admin_panel', description: 'Admin Panel' },
      { command: 'settings', description: 'Settings' },
    ])
    .catch((err: unknown) => log('warn', 'set_commands_failed', { cause: err instanceof Error ? err.message : String(err) }));

  bot.command('start', async (ctx) => {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (userId === undefined || chatId === undefined) return;
    const user = ensureUser(db, userId);
    ensurePrivateChat(db, user.id, userId);
    resetSession(userId);
    const view = mainMenu(userId, deps);
    // S1 is the whole menu: no reply keyboard is installed, so nothing sits under the input box.
    await ctx.api.sendRichMessage(chatId, { html: view.html }, { reply_markup: view.keyboard });
  });

  // The five remaining commands mirror the S1 buttons; each answers with a reply, not an edit.
  bot.command('addsource', async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    resetSession(userId);
    setSession(userId, { state: 'awaiting_source_link' });
    await replyWith(ctx, addSourceView(cfg.telegramBeta, langFor(ensureUser(db, userId).locale)));
  });

  bot.command('download', async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    await startDownload(ctx, deps, userId);
  });

  bot.command('my_sources', async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    resetSession(userId);
    await openSourcesFor(ctx, deps, userId);
  });

  bot.command('schedule', async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    resetSession(userId);
    await openScheduleFor(ctx, deps, userId);
  });

  bot.command('filter', async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    resetSession(userId);
    await openFilterFor(ctx, deps, userId);
  });

  bot.command('supported_sites', async (ctx) => replyWith(ctx, supportedSitesView()));
  bot.command('language', async (ctx) => replyWith(ctx, languageView()));

  bot.command('settings', async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    resetSession(userId);
    await openSettingsFor(ctx, deps, userId);
  });

  bot.command('about', async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    await replyWith(ctx, aboutView(userId));
  });

  // A command Telegram shows in the menu but the bot does not handle would be a dead entry.
  bot.command('help', async (ctx) => replyWith(ctx, helpView()));

  // §13.1: the operator's only command, and only the operator's.
  bot.command('status', async (ctx) => {
    if (ctx.from?.id !== cfg.adminChatId) return;
    await ctx.reply(statusText(db));
  });

  // The panel is the operator's; anyone else gets the same closed-door answer as a stranger.
  bot.command('admin_panel', async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!isAdmin(cfg, userId)) return deny(ctx, db, userId);
    await openAdminPanel(ctx, deps);
  });

  bot.on('message:text', async (ctx) => {
    const userId = ctx.from.id;
    const threadId = ctx.message.message_thread_id;
    if (threadId !== undefined) captureTopic(db, ctx.chat.id, threadId);
    // An admin typing into a panel step is never a source link or a menu label.
    if (await handleAdminInput(ctx, deps, userId)) return;
    // A tapped reply-keyboard button is an action, never a link to resolve and never a keyword list.
    if (await handleReplyMenu(ctx, deps, userId, ctx.message.text)) return;
    // A keyword prompt owns the next ordinary message until it is answered (ADR-020).
    if (await handleKeywordInput(ctx, deps, userId)) return;
    if (getSession(userId).state === 'awaiting_source_link') await handleSourceLink(ctx, deps);
    else await handleFreeText(ctx, deps);
  });

  // ADR-014: a channel/group is registered only after the bot's rights are proven.
  bot.on('my_chat_member', async (ctx) => {
    const { chat, new_chat_member: member } = ctx.myChatMember;
    if (chat.type === 'private') return;
    if (member.status === 'left' || member.status === 'kicked') {
      demoteChat(db, chat.id);
      log('info', 'chat_removed', { chat: chat.id });
      return;
    }
    await verifyAndStoreChat(ctx, deps, chat.id);
  });

  bot.on('callback_query:data', (ctx) => handleCallback(ctx, deps));
  // Inline queries have their own deadline; detaching keeps one slow query from stalling the update loop.
  bot.on('inline_query', (ctx) => {
    void handleInlineQuery(ctx, deps).catch((err: unknown) => log('warn', 'inline_failed', { cause: err instanceof Error ? err.message : String(err) }));
  });

  bot.catch((err) => {
    const cause = err.error instanceof Error ? err.error.message : String(err.error);
    log('error', 'bot_update_failed', { update: err.ctx.update.update_id, cause });
  });

  return bot;
}

export function isTrusted(url: string, cfg: Config): boolean {
  return url.startsWith(cfg.rsshubBase) || TRUSTED_PREFIXES.some((prefix) => url.startsWith(prefix));
}

/** Screens are shared by buttons (edit) and commands (reply); this is the reply half. */
function replyWith(ctx: Context, view: { text: string; keyboard: InlineKeyboard }): Promise<unknown> {
  return ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
}
