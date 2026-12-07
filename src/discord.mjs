// Discord: a ping when a VOD's clips are done (with the videos attached when they
// fit), and the 30-minute submit reminder after posting.
//
// A campaign's messages go to its own channel once the bot has made one (the
// map is in media/discord.json), posted with the bot's token. Without one they
// go to the #clips-ready webhook. Submit reminders always use the #posted webhook.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { loadEnv } from "./env.mjs";
import { MEDIA, clock } from "./util.mjs";

// Discord's upload limit for a server without boosts.
const MAX_ATTACHMENT = 10 * 1024 * 1024;
const CHANNELS = `${MEDIA}discord.json`;
const API = "https://discord.com/api/v10";

// { campaignId: channelId } for the campaigns that have their own channel.
export function campaignChannels() {
  if (!existsSync(CHANNELS)) return {};
  try {
    return JSON.parse(readFileSync(CHANNELS, "utf8")).channels ?? {};
  } catch {
    return {};
  }
}

export function saveCampaignChannels(channels) {
  writeFileSync(CHANNELS, `${JSON.stringify({ channels }, null, 2)}\n`);
}

// Where a message goes: { channel, fallback } to post as the bot (falling back
// to the webhook if that fails), { webhook } for a webhook, or null for nowhere.
export function route({ which = "ready", campaign } = {}, env = loadEnv(), channels = campaignChannels()) {
  if (which === "posted") {
    const url = env.DISCORD_POSTED_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL;
    return url ? { webhook: url } : null;
  }
  const channel = campaign && env.DISCORD_BOT_TOKEN ? channels[campaign] : null;
  if (channel) return { channel, fallback: env.DISCORD_WEBHOOK_URL || null };
  return env.DISCORD_WEBHOOK_URL ? { webhook: env.DISCORD_WEBHOOK_URL } : null;
}

export const discordConfigured = (which = "ready", campaign) => Boolean(route({ which, campaign }));

async function post(url, headers, body, file) {
  let init;
  if (file) {
    const form = new FormData();
    form.set("payload_json", JSON.stringify(body));
    form.set("files[0]", new Blob([readFileSync(file)], { type: "video/mp4" }), basename(file));
    init = { method: "POST", headers, body: form };
  } else {
    init = { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) };
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, init);
    if (res.status === 429) {
      const wait = Number(res.headers.get("retry-after") ?? 2);
      await new Promise((r) => setTimeout(r, wait * 1000 + 250));
      continue;
    }
    if (!res.ok) {
      const err = new Error(`Discord returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }
  throw new Error("Discord kept rate-limiting us.");
}

// Sends a message. `campaign` (an id) sends it to that campaign's channel if it has one.
export async function sendDiscord(payload, { file, which = "ready", campaign } = {}) {
  const env = loadEnv();
  const to = route({ which, campaign }, env);
  if (!to) throw new Error("There's nowhere to send it: set DISCORD_WEBHOOK_URL, or run the bot so the campaign gets a channel.");
  const body = { allowed_mentions: { parse: [] }, ...payload };
  if (to.channel) {
    try {
      return await post(`${API}/channels/${to.channel}/messages`, { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, body, file);
    } catch (err) {
      // No access to the channel (deleted, or a missing permission): use the webhook.
      if (!to.fallback || ![403, 404].includes(err.status)) throw err;
      console.log(`  Couldn't post in ${campaign}'s channel (${err.message.slice(0, 120)}), so it went to the webhook`);
      return post(`${to.fallback}?wait=true`, {}, body, file);
    }
  }
  return post(`${to.webhook}?wait=true`, {}, body, file);
}

const cut = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

export async function notifyClipsReady(job, clips, { campaign, how }) {
  const source = job.meta?.title ? `${job.meta.name}: ${job.meta.title}` : basename(job.input);
  const send = (payload, opts = {}) => sendDiscord(payload, { ...opts, campaign: campaign.id });
  await send({
    content: cut(`**${clips.length} clip${clips.length === 1 ? "" : "s"} ready** for ${campaign.name} from ${source} (${how}). Review, then post and run \`npm run posted -- <link> --campaign ${campaign.id}\` to start the 30-minute submit timer.`, 1900),
  });
  for (const clip of clips) {
    const vodTime = job.offset + clip.start;
    const lines = [
      `**#${clip.rank}${clip.hook ? ` · ${clip.hook}` : ""}**${clip.score ? ` · ${clip.score}/10` : ""}`,
      `${(clip.end - clip.start).toFixed(0)} s from ${clock(vodTime)} in the VOD${job.vodId ? ` (<https://www.twitch.tv/videos/${job.vodId}?t=${Math.floor(vodTime)}s>)` : ""}`,
      clip.why,
      `Caption: ${clip.lint.caption}`,
      clip.lint.errors.length ? `⛔ ${clip.lint.errors.join("; ")}` : "✅ Passes the campaign rules",
      clip.lint.warnings.length ? `⚠️ ${clip.lint.warnings.join("; ")}` : "",
    ].filter(Boolean);
    const attach = clip.video && clip.bytes <= MAX_ATTACHMENT;
    if (clip.video && !attach) lines.push(`File (${(clip.bytes / 1048576).toFixed(1)} MB, too big to attach): \`${clip.video}\``);
    await send({ content: cut(lines.join("\n"), 1990) }, { file: attach ? clip.video : undefined });
  }
}
