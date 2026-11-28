import { ChannelType, PermissionFlagsBits as P, REST, Routes } from 'discord.js';
import { z } from 'zod';
import { type DiscordAPI, registerGuildCommands } from './discord.js';
import { UserError } from './util.js';

const requiredPermissions = {
  ViewChannel: P.ViewChannel,
  SendMessages: P.SendMessages,
  ReadMessageHistory: P.ReadMessageHistory,
  CreatePublicThreads: P.CreatePublicThreads,
  SendMessagesInThreads: P.SendMessagesInThreads,
  ManageThreads: P.ManageThreads,
};
export const discordSetupPermissions = Object.values(requiredPermissions).reduce(
  (all, p) => all | p,
  0n,
);
const id = z.string().regex(/^\d+$/);
const named = z.object({ id, name: z.string() });
const overwrite = z.object({ id, type: z.number(), allow: id, deny: id });
const channelSchema = named.extend({
  type: z.number(),
  permission_overwrites: z.array(overwrite),
});

// Only Bot authentication and documented APIs are used. No user OAuth token is needed.
export class DiscordSetupClient {
  constructor(readonly rest: DiscordAPI) {}
  static create(token: string) {
    return new DiscordSetupClient(
      new REST({
        version: '10',
        timeout: 15000,
        retries: 1,
        rejectOnRateLimit: () => true,
      }).setToken(token),
    );
  }
  async identity() {
    const app = named
      .extend({
        bot_require_code_grant: z.boolean(),
        interactions_endpoint_url: z.string().nullish(),
      })
      .parse(await this.rest.get(Routes.currentApplication()));
    const bot = z
      .object({ id, username: z.string(), bot: z.literal(true) })
      .parse(await this.rest.get(Routes.user()));
    if (app.bot_require_code_grant)
      throw new UserError(
        'Developer Portal の Bot → Requires OAuth2 Code Grant をオフにしてください',
      );
    if (app.interactions_endpoint_url)
      throw new UserError(
        '専用 Bot の Interactions Endpoint URL を空にしてください。Factory は Gateway を使います',
      );
    return { applicationId: app.id, botId: bot.id, name: app.name };
  }
  invite(applicationId: string) {
    const url = new URL('https://discord.com/oauth2/authorize');
    url.search = new URLSearchParams({
      client_id: applicationId,
      scope: 'bot applications.commands',
      permissions: String(discordSetupPermissions),
      integration_type: '0',
    }).toString();
    return url.href;
  }
  async guilds() {
    const guilds: z.infer<typeof named>[] = [];
    let after = '0';
    for (;;) {
      const batch = z.array(named).parse(
        await this.rest.get(Routes.userGuilds(), {
          query: new URLSearchParams({ limit: '200', after }),
        }),
      );
      guilds.push(...batch);
      if (batch.length < 200) return guilds;
      const next = batch.reduce((max, g) => (BigInt(g.id) > BigInt(max) ? g.id : max), after);
      if (next === after) throw new UserError('Discord のサーバー一覧を取得できませんでした', 502);
      after = next;
    }
  }
  async channels(guildId: string, botId: string) {
    const [rawGuild, rawMember, rawChannels] = await Promise.all([
      this.rest.get(Routes.guild(guildId)),
      this.rest.get(Routes.guildMember(guildId, botId)),
      this.rest.get(Routes.guildChannels(guildId)),
    ]);
    const guild = named
      .extend({ roles: z.array(z.object({ id, permissions: id })) })
      .parse(rawGuild);
    const member = z.object({ roles: z.array(id) }).parse(rawMember);
    const roles = new Set([guildId, ...member.roles]);
    const base = guild.roles.reduce(
      (p, r) => (roles.has(r.id) ? p | BigInt(r.permissions) : p),
      0n,
    );
    return z
      .array(channelSchema)
      .parse(rawChannels)
      .filter((channel) => channel.type === ChannelType.GuildText)
      .map((channel) => {
        let effective = base;
        const apply = (items: z.infer<typeof overwrite>[]) => {
          const deny = items.reduce((p, o) => p | BigInt(o.deny), 0n);
          const allow = items.reduce((p, o) => p | BigInt(o.allow), 0n);
          effective = (effective & ~deny) | allow;
        };
        if (!(base & P.Administrator)) {
          apply(channel.permission_overwrites.filter((o) => o.type === 0 && o.id === guildId));
          apply(
            channel.permission_overwrites.filter(
              (o) => o.type === 0 && o.id !== guildId && roles.has(o.id),
            ),
          );
          apply(channel.permission_overwrites.filter((o) => o.type === 1 && o.id === botId));
        }
        const missing = Object.entries(requiredPermissions)
          .filter(([, p]) => !(base & P.Administrator) && (effective & p) !== p)
          .map(([name]) => name);
        return { id: channel.id, name: channel.name, missing };
      });
  }
  register(applicationId: string, guildId: string) {
    return registerGuildCommands(applicationId, guildId, this.rest);
  }
}
