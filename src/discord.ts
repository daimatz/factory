import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  REST,
  Routes,
  SlashCommandBuilder,
  ChannelType,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type Message,
} from 'discord.js';
import { Config } from './config.js';
import { Service } from './service.js';
import { Task } from './types.js';
import { errorMessage, hash, redact, UserError } from './util.js';

export function commands() {
  const command = new SlashCommandBuilder()
    .setName('factory')
    .setDescription('プロジェクトの Factory を操作します');
  command.addSubcommand((s) =>
    s
      .setName('new')
      .setDescription('依頼を GitHub Issue として登録')
      .addStringOption((o) =>
        o.setName('repo').setDescription('登録済み repo の名前').setRequired(true),
      )
      .addStringOption((o) =>
        o.setName('request').setDescription('依頼内容').setRequired(true).setMaxLength(2000),
      ),
  );
  command.addSubcommand((s) =>
    s
      .setName('start')
      .setDescription('既存 Issue から開始')
      .addStringOption((o) =>
        o.setName('issue').setDescription('repo#番号 または Issue URL').setRequired(true),
      ),
  );
  for (const name of ['status', 'pause', 'resume', 'cancel'])
    command.addSubcommand((s) =>
      s
        .setName(name)
        .setDescription(
          (
            {
              status: '進捗を表示',
              pause: '処理を停止',
              resume: '処理を再開',
              cancel: '処理を取り消す',
            } as Record<string, string>
          )[name]!,
        )
        .addStringOption((o) =>
          o.setName('task').setDescription('Task ID（スレッド内では省略可能）'),
        ),
    );
  command.addSubcommand((s) =>
    s
      .setName('reply')
      .setDescription('補足・回答を GitHub に保存（設計中は設計 PR）')
      .addStringOption((o) => o.setName('message').setDescription('補足・回答').setRequired(true))
      .addStringOption((o) => o.setName('task').setDescription('Task ID')),
  );
  command.addSubcommand((s) =>
    s
      .setName('changes')
      .setDescription('修正を依頼')
      .addStringOption((o) => o.setName('message').setDescription('修正内容').setRequired(true))
      .addStringOption((o) => o.setName('task').setDescription('Task ID')),
  );
  command.addSubcommand((s) => s.setName('list').setDescription('Task の一覧を表示'));
  command.addSubcommand((s) =>
    s
      .setName('model')
      .setDescription('プロジェクト全体の AI モデルを確認・変更（既存 Task は停止）')
      .addStringOption((o) =>
        o
          .setName('model')
          .setDescription('変更するモデル ID（OpenCode は provider/model）')
          .setMinLength(1)
          .setMaxLength(200),
      )
      .addStringOption((o) =>
        o
          .setName('profile')
          .setDescription('author / reviewer など。変更時の省略は標準の両方')
          .setMinLength(1)
          .setMaxLength(100),
      ),
  );
  return [command.toJSON()];
}
export async function registerCommands(config: Config) {
  const d = config.value.discord;
  if (!d.enabled) return;
  const token = process.env[d.bot_token_env];
  if (!d.application_id || !d.guild_id || !d.channel_id || !token)
    throw new UserError(
      'Discord の application_id / guild_id / channel_id と Bot トークンを設定してください',
    );
  await registerGuildCommands(
    d.application_id,
    d.guild_id,
    new REST({ version: '10', timeout: 15000 }).setToken(token),
  );
}

export type DiscordAPI = Pick<REST, 'get' | 'post' | 'patch'>;
export async function registerGuildCommands(
  applicationId: string,
  guildId: string,
  rest: DiscordAPI,
) {
  const existing = (await rest.get(Routes.applicationGuildCommands(applicationId, guildId))) as {
    id: string;
    name: string;
  }[];
  const command = commands()[0]!,
    found = existing.find((c) => c.name === 'factory');
  // Preserve commands owned by other integrations using the same application.
  if (found)
    await rest.patch(Routes.applicationGuildCommand(applicationId, guildId, found.id), {
      body: command,
    });
  else
    await rest.post(Routes.applicationGuildCommands(applicationId, guildId), {
      body: command,
    });
}

export class DiscordBot {
  readonly client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    rest: { timeout: 15000 },
  });
  private timer?: NodeJS.Timeout;
  private notifying = false;
  private stopped = false;
  private handlers = new Set<Promise<void>>();
  constructor(public service: Service) {
    this.client.on(Events.InteractionCreate, (i) => {
      if (
        !this.stopped &&
        ((i.isChatInputCommand() && i.commandName === 'factory') ||
          (i.isButton() && i.customId.startsWith('factory:')))
      )
        this.handle(this.interact(i as ChatInputCommandInteraction | ButtonInteraction));
    });
    this.client.on(Events.MessageCreate, (m) => {
      if (!this.stopped) this.handle(this.mention(m));
    });
    this.client.on(Events.Error, (e) => this.status(errorMessage(e)));
    this.client.on(Events.ShardReconnecting, () => this.status('再接続中'));
    this.client.on(Events.ClientReady, () => {
      this.status('接続済み');
      void this.notify();
    });
  }
  get config() {
    return this.service.config;
  }
  get store() {
    return this.service.store;
  }
  private status(value: string) {
    if (!this.stopped) this.store.set('discord.status', value);
  }
  async start() {
    const d = this.config.value.discord;
    if (!d.enabled) {
      this.status('無効');
      return;
    }
    if (!d.application_id || !d.guild_id || !d.channel_id || !process.env[d.bot_token_env]) {
      this.status('未設定: 接続情報を設定して再起動してください');
      return;
    }
    this.timer = setInterval(() => void this.notify(), 5000);
    try {
      await registerCommands(this.config);
      if (!this.stopped) await this.client.login(process.env[d.bot_token_env]);
    } catch (e) {
      this.status(errorMessage(e));
    }
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.client.destroy();
    await Promise.allSettled(this.handlers);
    while (this.notifying) await new Promise((r) => setTimeout(r, 30));
  }
  private handle(promise: Promise<void>) {
    this.handlers.add(promise);
    void promise
      .catch((e) => this.status(errorMessage(e)))
      .finally(() => this.handlers.delete(promise));
  }
  private allowed(guildId: string | null, channelId: string, parentId?: string | null) {
    return (
      guildId === this.config.value.discord.guild_id &&
      (channelId === this.config.value.discord.channel_id ||
        parentId === this.config.value.discord.channel_id)
    );
  }
  private task(id: string | null, channelId: string): Task {
    const task = id
      ? this.store.task(id)
      : this.store.tasks().find((t) => t.discordThread === channelId);
    if (!task) throw new UserError('Task ID を指定するか Task スレッドで操作してください');
    return task;
  }
  private async interact(i: ChatInputCommandInteraction | ButtonInteraction) {
    try {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      if (
        !this.allowed(
          i.guildId,
          i.channelId,
          i.channel?.isThread() ? i.channel.parentId : undefined,
        )
      )
        throw new UserError('設定済みのチャンネルまたは Task スレッドで操作してください');
      const actor = `discord:${i.user.id}`;
      let message = '操作を受け付けました';
      if (i.isButton()) {
        const key = i.customId.slice('factory:'.length),
          op = this.store.operation<any>('discord-action:' + key);
        if (!op) throw new UserError('通知が古くなっています。最新の進捗から操作してください');
        const { id, sha, inputHash, action, generation, state } = op.body;
        const current = this.store.task(id);
        if (current.generation !== generation || current.state !== state)
          throw new UserError('通知の後に状態が変わりました。最新の通知から操作してください');
        if (action === 'changes')
          message = `修正は /factory changes task:${id} message:修正内容 で依頼してください。`;
        else {
          await this.service.action(id, action, { actor, source: 'discord', sha, inputHash });
          this.store.putOperation('discord-action:' + key, 'discord-action', 'done', op.body);
        }
      } else {
        const sub = i.options.getSubcommand();
        if (sub === 'new') {
          const request = i.options.getString('request', true),
            result = await this.service.create(
              i.options.getString('repo', true),
              request.split('\n')[0]!.slice(0, 240),
              request,
              actor,
              i.id,
            );
          message = result.task
            ? this.text(result.task)
            : 'Issue 登録を保存しました。GitHub への反映を確認中です。';
        } else if (sub === 'start')
          message = this.text(
            await this.service.start(i.options.getString('issue', true), 'discord'),
          );
        else if (sub === 'list')
          message =
            this.store
              .tasks()
              .slice(0, 15)
              .map((t) => `${t.id} · ${t.state} · ${t.issue.html_url}`)
              .join('\n') || 'Task はまだありません';
        else if (sub === 'model') {
          const model = i.options.getString('model');
          const profile = i.options.getString('profile') ?? undefined;
          const result = model
            ? await this.service.changeModel(model, { profile, actor, requestId: i.id })
            : undefined;
          message = [
            result?.duplicate
              ? 'この操作は処理済みです。現在の設定を表示します。'
              : result?.changed
                ? 'AI モデルを保存し、再起動なしで反映しました。'
                : result
                  ? '指定したモデルは設定済みです。'
                  : '現在の AI モデル',
            '対象: プロジェクト全体（Task スレッドから操作しても同じです）',
            ...this.service
              .models(profile)
              .map((p) => `${p.name} · ${p.adapter} · ${p.model ?? '未指定（CLI の既定）'}`),
            result?.changed && !result.duplicate && result.paused.length
              ? `既存 Task ${result.paused.length} 件を停止しました。/factory resume task:Task ID で設計から再評価します。`
              : '',
            model
              ? 'モデルの利用可否は次の AI 実行で確認します。'
              : '変更: /factory model model:モデルID [profile:reviewer]',
          ]
            .filter(Boolean)
            .join('\n');
        } else {
          const task = this.task(i.options.getString('task'), i.channelId);
          if (sub === 'status') message = this.text(task);
          else if (sub === 'reply')
            await this.service.reply(task.id, i.options.getString('message', true), actor, i.id);
          else
            await this.service.action(task.id, sub, {
              actor,
              source: 'discord',
              message: i.options.getString('message') ?? undefined,
            });
        }
      }
      await i.editReply({
        content: redact(message).slice(0, 1950),
        allowedMentions: { parse: [] },
      });
    } catch (e) {
      const body = {
        content: redact(errorMessage(e)).slice(0, 1900),
        allowedMentions: { parse: [] as never[] },
      };
      try {
        if (i.deferred || i.replied) await i.editReply(body);
        else await i.reply({ ...body, flags: MessageFlags.Ephemeral });
      } catch {}
    }
  }
  private async mention(m: Message) {
    if (
      this.stopped ||
      m.author.bot ||
      m.webhookId ||
      !this.client.user ||
      !m.mentions.users.has(this.client.user.id) ||
      !this.allowed(m.guildId, m.channelId, m.channel.isThread() ? m.channel.parentId : undefined)
    )
      return;
    const key = 'discord-message:' + m.id;
    if (this.store.operation(key)) return;
    const content = m.content.replace(new RegExp(`<@!?${this.client.user.id}>`, 'g'), '').trim();
    if (!content) return;
    this.store.putOperation(key, 'discord-message', 'pending', {
      channel: m.channelId,
      message: m.id,
      actor: m.author.id,
      content,
    });
    await this.deliverMentions();
  }
  private async deliverMentions() {
    for (const op of this.store.operations('discord-message', 'pending')) {
      try {
        const task = this.store.tasks().find((t) => t.discordThread === op.body.channel);
        if (task)
          await this.service.reply(task.id, op.body.content, `discord:${op.body.actor}`, op.key);
        else {
          const split = /^(\S+)\s+([\s\S]+)$/.exec(op.body.content);
          if (!split) throw new UserError('@Factory repo名 依頼内容 の形式で入力してください');
          const result = await this.service.create(
            split[1]!,
            split[2]!.split('\n')[0]!.slice(0, 240),
            split[2]!,
            `discord:${op.body.actor}`,
            op.key,
          );
          if (result.pending) continue;
        }
        this.store.putOperation(op.key, 'discord-message', 'done', op.body);
      } catch (e) {
        this.store.event(null, 'discord_error', errorMessage(e));
        this.store.putOperation(op.key, 'discord-message', 'failed', {
          ...op.body,
          error: errorMessage(e),
        });
      }
    }
  }
  private text(task: Task) {
    return [
      `**${task.id} · ${task.state}**`,
      task.issue.title,
      task.reason,
      task.issue.html_url,
      task.design.url ? '設計: ' + task.design.url : '',
      task.implementation.url ? '実装: ' + task.implementation.url : '',
      `${this.config.value.server.public_url}/?task=${task.id}`,
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 1900);
  }
  private buttons(task: Task) {
    const actions =
      task.state === 'awaiting_design_approval'
        ? []
        : task.state === 'awaiting_implementation_approval'
          ? ['approve', 'changes']
          : ['paused', 'blocked', 'clarifying'].includes(task.state)
            ? ['resume']
            : ['completed', 'cancelled', 'rejected'].includes(task.state)
              ? []
              : ['pause'];
    if (!actions.length) return [];
    const revision = task[!task.design.mergedSha ? 'design' : 'implementation'];
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (const action of actions) {
      const key = hash({
        id: task.id,
        generation: task.generation,
        state: task.state,
        sha: revision.sha,
        inputHash: task.inputHash,
        action,
      }).slice(0, 40);
      this.store.putOperation('discord-action:' + key, 'discord-action', 'pending', {
        id: task.id,
        sha: revision.sha,
        inputHash: task.inputHash,
        action,
        generation: task.generation,
        state: task.state,
      });
      row.addComponents(
        new ButtonBuilder()
          .setCustomId('factory:' + key)
          .setLabel(
            (
              {
                approve: 'この版を承認',
                changes: '修正を依頼',
                resume: '再開',
                pause: '停止',
              } as Record<string, string>
            )[action]!,
          )
          .setStyle(action === 'approve' ? ButtonStyle.Success : ButtonStyle.Secondary),
      );
    }
    return [row];
  }
  async notify() {
    if (this.notifying || this.stopped || !this.client.isReady()) return;
    this.notifying = true;
    try {
      await this.deliverMentions();
      const parent = await this.client.channels.fetch(this.config.value.discord.channel_id);
      if (!parent || parent.type !== ChannelType.GuildText)
        throw new UserError(
          'Discord の channel_id はサーバーのテキストチャンネルを指定してください',
        );
      let failures = 0;
      for (const task of this.store.tasks()) {
        try {
          if (this.stopped) return;
          const version = hash({
            text: this.text(task),
            generation: task.generation,
            sha: task.design.sha,
            implementation: task.implementation.sha,
          });
          if (task.discordVersion === version) continue;
          const payload = {
            content: this.text(task),
            components: this.buttons(task),
            allowedMentions: { parse: [] as never[] },
          };
          let channel: typeof parent | any = parent;
          if (task.discordThread) {
            try {
              const thread = await this.client.channels.fetch(task.discordThread);
              if (thread?.isThread()) {
                if (thread.archived) await thread.setArchived(false);
                channel = thread;
              }
            } catch {}
          }
          if (channel === parent) {
            // Reconcile a previously sent parent message after an interrupted notification.
            const messages = await parent.messages.fetch({ limit: 100 });
            let anchor = messages.find(
              (m) => m.author.id === this.client.user!.id && m.content.startsWith(`**${task.id} ·`),
            );
            if (!anchor)
              anchor = await parent.send({
                content: this.text(task),
                allowedMentions: { parse: [] },
              });
            try {
              channel =
                anchor.thread ??
                (await anchor.startThread({
                  name: `${task.id} ${task.issue.title}`.slice(0, 100),
                  autoArchiveDuration: 1440,
                }));
              this.store.change(task.id, (t) => {
                t.discordThread = channel.id;
                delete t.discordMessage;
              });
              task.discordMessage = undefined;
            } catch {
              channel = parent;
              task.discordMessage = anchor.id;
            }
          }
          let message = task.discordMessage
            ? await channel.messages.fetch(task.discordMessage).catch(() => undefined)
            : undefined;
          if (!message) {
            const recent = await channel.messages.fetch({ limit: 100 });
            message = recent.find(
              (m: Message) =>
                m.author.id === this.client.user!.id && m.content.startsWith(`**${task.id} ·`),
            );
          }
          if (message) await message.edit(payload);
          else message = await channel.send(payload);
          this.store.change(task.id, (t) => {
            t.discordMessage = message.id;
            t.discordVersion = version;
          });
        } catch (e) {
          failures++;
          this.store.event(task.id, 'discord_error', errorMessage(e));
        }
      }
      this.status(failures ? `接続済み (${failures} 件の通知を再試行待ち)` : '接続済み');
    } catch (e) {
      this.status('通知待ち: ' + errorMessage(e));
    } finally {
      this.notifying = false;
    }
  }
}
