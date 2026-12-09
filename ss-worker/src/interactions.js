// Routes verified Discord interactions (slash commands, components, modals)
// to their handlers. The handlers themselves live in commands.js, modals.js,
// setupflow.js, and panelcomponents.js.

import {
  EPHEMERAL_FLAG,
  POST_STATUS_COMMAND,
  OVERRIDE_COMMAND,
  MANUAL_STATUS_COMMAND,
  ANNOUNCE_COMMAND,
  REQUEST_ANNOUNCEMENT_COMMAND,
  ALL_STATUS_LABELS
} from './constants.js';
import {
  jsonResponse,
  interactionResponse,
  deferredInteractionResponse,
  updateInteractionOriginal,
  memberIsAdmin,
  getInvokerId,
  dmUser
} from './discord.js';
import { getSubscribers, setSubscriber } from './subscriptions.js';
import { getConfig, getEffectiveConfig, canUseCommands, canConfigure, canMemberExecuteCommand, getCommandTier } from './config.js';
import { buildStatusPayload } from './embeds.js';
import { maybePushMemberCheckChange } from './check.js';
import { buildControlPanelPayload, applyConfigUpdate, buildWorkerUpdatesPayload } from './panel.js';
import {
  runCalendarCommand,
  runHistoryCommand,
  runDistrictsCommand,
  runOutagesCommand,
  runStatsCommand,
  runEventsCommand,
  runTermsCommand,
  runPrivacyCommand,
  runWidgetCommand,
  runStatusCommand,
  runHelpCommand,
  runSnowdayCommand,
  runNotifyCommand,
  runSocialLinkCommand,
  runMyDataViewCommand,
  runMyDataDeletePrompt,
  runMySchoolCommand,
  runHealthCommand,
  runPostStatusCommand,
  runManualStatusCommand,
  runAddRoleDmCommand,
  runDankStaffSetupCommand,
  runDankMemerCommand,
  runStaffAppSetupCommand,
  handlePanelRefresh,
  runSetupJoinLogsCommand,
  runEmailChannelCommand,
  runDistrictChannelCommand,
  runSearchEmailsCommand
} from './commands.js';
import { handleModalSubmit } from './modals.js';
import { logAction } from './actionlog.js';
import {
  handleSetupCommand,
  setupAlertChannelStep,
  setupStaffRoleStep,
  handleSetupFinalize
} from './setupflow.js';
import { handlePanelComponent, handleTestAlert } from './panelcomponents.js';
import { purgeGuildData, removeFromGuildIndex } from './cleanup.js';
import {
  MY_PINGS_VALUE,
  buildMyPingsPanel,
  handleMyPingsSubmit,
  buildMyWeatherPingsPanel,
  handleMyWeatherPingsSubmit
} from './rolepanel.js';
import { handleGreeterInteraction } from './greeter.js';
import { isGuildBlocked } from './blocklist.js';
import { handleSetupClasses, handleMapMyClass } from './mapcommands.js';
import { handleScreenshotInteraction } from './screenshot.js';
import { recordAnalyticsEvent } from './analytics.js';

const OWNER_ONLY_COMMANDS = ['ownerpanel', 'ownerpannel', 'emergency', 'emergencyleave', 'backup-db', 'backupdb'];

export async function handleInteraction(body, env, ctx) {
  if (body.type === 1) return jsonResponse({ type: 1 });

  const guildId = body.guild_id || '';
  const actionName = body.data?.name || body.data?.custom_id || '';
  if (actionName) {
    const interType = body.type === 2 ? 'slash' : (body.type === 3 ? 'button' : (body.type === 5 ? 'modal' : 'other'));
    recordAnalyticsEvent(env, {
      event: 'interaction',
      status: interType,
      guildId,
      detail: actionName
    });
  }

  // Owner lockdown: blocked servers get no interactions (the owner stays
  // exempt so they can still look around and unblock from the panel).
  if (guildId && await isGuildBlocked(env, guildId)) {
    const invokerId = getInvokerId(body);
    if (!env.OWNER_ID || invokerId !== String(env.OWNER_ID).trim()) {
      return interactionResponse({
        content: '🔒 This server has been restricted by the bot owner.',
        flags: EPHEMERAL_FLAG
      });
    }
  }

  if (body.type === 2 && body.data && body.data.name) {
    const cmdName = body.data.name;
    if (cmdName !== 'ownerpanel' && cmdName !== 'ownerpannel' && cmdName !== 'emergency' && cmdName !== 'emergencyleave' && cmdName !== 'backup-db' && cmdName !== 'backupdb') {
      const config = await getConfig(env, guildId);
      const disabled = Array.isArray(config.disabled_commands) ? config.disabled_commands : [];
      if (disabled.includes(cmdName)) {
        return interactionResponse({
          content: `❌ The \`/${cmdName}\` command has been disabled in this server by the bot owner.`,
          flags: EPHEMERAL_FLAG
        });
      }
    }
  }

  if (body.type === 4) {
    const cmdName = body.data?.name || '';
    const focusedOption = body.data?.options?.find(o => o.focused) ||
      body.data?.options?.[0]?.options?.find(o => o.focused) || null;
    const focusedValue = String(focusedOption?.value || '').trim();

    const choices = [];

    if (cmdName === 'searchemails') {
      if (env.DB) {
        try {
          const { searchEmailsInD1 } = await import('./db.js');
          const results = await searchEmailsInD1(env.DB, guildId, focusedValue || 'a', 8);
          for (const r of results) {
            const label = String(r.subject || '').slice(0, 95);
            if (label && !choices.some(c => c.name === label)) {
              choices.push({ name: label, value: label });
            }
          }
        } catch {}
      }
      if (choices.length === 0) {
        const defaults = ['Delay', 'Closure', 'Early Dismissal', 'Newsletter', 'Bus', 'Calendar', 'Interim Reports'];
        for (const d of defaults) {
          if (!focusedValue || d.toLowerCase().includes(focusedValue.toLowerCase())) {
            choices.push({ name: d, value: d });
          }
        }
      }
    } else if (cmdName === 'events') {
      // Events live in calendar_event:<guild>:<date> keys; the old code read a
      // config.calendar_events list that nothing ever wrote, so this was
      // always empty. The option being filled in is `/events remove date`.
      try {
        const { listCalendarEvents } = await import('./calendar.js');
        const events = await listCalendarEvents(env, guildId);
        const q = focusedValue.toLowerCase();
        for (const ev of events) {
          const name = `${ev.dateStr} — ${ev.eventStr}`.slice(0, 100);
          if (!q || name.toLowerCase().includes(q)) choices.push({ name, value: ev.dateStr });
          if (choices.length >= 25) break;
        }
      } catch {}
    } else if (cmdName === 'manualstatus') {
      const statuses = [
        { name: 'Normal Operations', value: 'normal_operations' },
        { name: 'Schools Closed', value: 'schools_closed' },
        { name: 'Schools & Offices Closed', value: 'schools_and_offices_closed' },
        { name: 'Schools Open 2 Hours Late', value: 'schools_open_2_hours_late' },
        { name: 'Schools Close 3 Hours Early', value: 'schools_close_3_hours_early' }
      ];
      for (const s of statuses) {
        if (!focusedValue || s.name.toLowerCase().includes(focusedValue.toLowerCase())) {
          choices.push(s);
        }
      }
    } else if (cmdName === 'districtchannel') {
      try {
        const { DISTRICTS } = await import('./districts.js');
        for (const d of DISTRICTS) {
          const label = `${d.name} (${d.id.toUpperCase()})`.slice(0, 100);
          if (!focusedValue || label.toLowerCase().includes(focusedValue.toLowerCase()) || d.id.toLowerCase().includes(focusedValue.toLowerCase())) {
            choices.push({ name: label, value: d.id });
          }
        }
      } catch {}
    }

    return jsonResponse({
      type: 8,
      data: { choices: choices.slice(0, 25) }
    });
  }

  if (body.type === 5) {
    return await handleModalSubmit(body, env, ctx, guildId);
  }

  if (body.type === 2 && body.data && body.data.name === 'setup') {
    if (!memberIsAdmin(body.member)) {
      return interactionResponse({
        content: '❌ This command is only allowed for users with Administrator permissions.',
        flags: EPHEMERAL_FLAG
      });
    }
    const setupDone = await env.STATUS_KV.get(`setup_done:${guildId}`);
    return handleSetupCommand(body, env, guildId, setupDone);
  }

  // /mydata — admin-only data transparency, per the Privacy Policy.
  if (body.type === 2 && body.data && body.data.name === 'mydata') {
    if (!memberIsAdmin(body.member)) {
      return interactionResponse({
        content: '❌ This command is only allowed for users with Administrator permissions.',
        flags: EPHEMERAL_FLAG
      });
    }
    const options = Array.isArray(body.data.options) ? body.data.options : [];
    const sub = options[0] && options[0].type === 1 ? String(options[0].name) : '';
    if (sub === 'delete') {
      return interactionResponse(runMyDataDeletePrompt());
    }
    return interactionResponse(await runMyDataViewCommand(env, guildId));
  }

  // Read-only informational commands are open to every member (all ephemeral).
  if (body.type === 2 && body.data) {
    const name = body.data.name;

    // The owner's per-command tiers (everyone / staff / disabled) apply to
    // every command. This check used to sit after the commands below, so
    // /mapmyclass, /setupclasses, /screenshot, /notify, /myschool,
    // /social-link, /requestannouncement and the info commands ignored it.
    // Owner-only commands check the owner themselves.
    if (!OWNER_ONLY_COMMANDS.includes(name)) {
      const check = await canMemberExecuteCommand(name, body.member, env, guildId);
      if (!check.allowed) {
        return interactionResponse({ content: check.reason, flags: EPHEMERAL_FLAG });
      }
    }

    if (name === 'terms') return interactionResponse(runTermsCommand());
    if (name === 'privacy') return interactionResponse(runPrivacyCommand());
    if (name === 'widget') return interactionResponse(runWidgetCommand(env));
    if (name === 'help') return interactionResponse(runHelpCommand());
    if (name === 'notify') return interactionResponse(await runNotifyCommand(body, env));
    if (name === 'myschool') return interactionResponse(await runMySchoolCommand(body, env));
    if (name === 'social-link') return interactionResponse(await runSocialLinkCommand(body, env));
    if (name === 'setupclasses') return await handleSetupClasses(body, env);
    if (name === 'mapmyclass') {
      // ctx is passed explicitly: `env` is shared by every request in the
      // isolate, so storing ctx on it let two concurrent requests swap them.
      return await handleMapMyClass(body, env, ctx);
    }
    if (name === 'screenshot') {
      ctx.waitUntil(handleScreenshotInteraction(body, env));
      return deferredInteractionResponse();
    }

    if (name === REQUEST_ANNOUNCEMENT_COMMAND) {
      return jsonResponse({
        type: 9,
        data: {
          title: '📝 Request an Announcement',
          custom_id: 'modal_requestannouncement',
          components: [
            {
              type: 1,
              components: [{
                type: 4,
                custom_id: 'input_request_summary',
                style: 2,
                label: 'Summary',
                placeholder: 'Brief summary of the announcement...',
                max_length: 1000,
                required: true
              }]
            },
            {
              type: 1,
              components: [{
                type: 4,
                custom_id: 'input_request_link',
                style: 1,
                label: 'Link to story (optional)',
                placeholder: 'https://example.com/story',
                max_length: 512,
                required: false
              }]
            }
          ]
        }
      });
    }

    if (name === 'ownerpanel' || name === 'ownerpannel') {
      const ownerId = String(env.OWNER_ID || '').trim();
      const invokerId = getInvokerId(body);
      if (!ownerId || invokerId !== ownerId) {
        return interactionResponse({ content: '🔒 Only the bot owner can use this command.', flags: EPHEMERAL_FLAG });
      }
      ctx.waitUntil((async () => {
        try {
          const ownerPayload = await buildWorkerUpdatesPayload(env);

          // Create a DM channel with the bot owner
          const dmChannelResp = await fetch('https://discord.com/api/v10/users/@me/channels', {
            method: 'POST',
            headers: {
              Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ recipient_id: invokerId })
          });

          if (dmChannelResp.ok) {
            const dmChannel = await dmChannelResp.json();
            await fetch(`https://discord.com/api/v10/channels/${dmChannel.id}/messages`, {
              method: 'POST',
              headers: {
                Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify(ownerPayload)
            });

            await updateInteractionOriginal(env, body.token, {
              content: '📬 Owner Panel has also been delivered to your DMs for permanent reference. You can view and refresh it below:',
              embeds: ownerPayload.embeds,
              components: ownerPayload.components
            });
          } else {
            throw new Error('Could not open a DM channel. Please check your privacy settings.');
          }
        } catch (e) {
          console.error('ownerpanel DM failed:', e);
          await updateInteractionOriginal(env, body.token, { content: '❌ Failed to send owner panel to DMs: ' + e.message });
        }
      })());
      return deferredInteractionResponse(true);
    }

    if (name === 'emergency' || name === 'emergencyleave') {
      const ownerId = String(env.OWNER_ID || '').trim();
      const invokerId = getInvokerId(body);
      if (!ownerId || invokerId !== ownerId) {
        return interactionResponse({ content: '🔒 Only the bot owner can use this command.', flags: EPHEMERAL_FLAG });
      }
      ctx.waitUntil((async () => {
        try {
          const config = await getConfig(env, guildId);
          const channelId = config.music_channel_id || body.channel_id;
          await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
            method: 'POST',
            headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: `GREET_BOT_COMMAND: EMERGENCY_LEAVE` })
          });
          await updateInteractionOriginal(env, body.token, {
            content: '🚨 **Emergency shutdown activated.** Music stopped, VC left, greetings disabled. HCPSS status checking is still running.'
          });
        } catch (e) {
          console.error('emergency dispatch failed:', e);
          await updateInteractionOriginal(env, body.token, { content: '❌ Failed to send emergency shutdown command: ' + e.message });
        }
      })());
      return deferredInteractionResponse(true);
    }

    if (name === 'backup-db' || name === 'backupdb') {
      const ownerId = String(env.OWNER_ID || '').trim();
      const invokerId = getInvokerId(body);
      if (!ownerId || invokerId !== ownerId) {
        return interactionResponse({ content: '🔒 Only the bot owner can use this command.', flags: EPHEMERAL_FLAG });
      }
      ctx.waitUntil((async () => {
        try {
          const { runD1Backup } = await import('./backup.js');
          const res = await runD1Backup(env);
          await updateInteractionOriginal(env, body.token, {
            content: `✅ **Cloudflare D1 Database Backup Complete!**\n• Stored to R2 bucket: \`${res.filename}\`\n• **${res.records} total records** backed up (${res.counts.statusHistory} status changes, ${res.counts.weatherEvents} weather alerts, ${res.counts.emails} emails).`
          });
        } catch (e) {
          console.error('backup-db failed:', e);
          await updateInteractionOriginal(env, body.token, { content: '❌ Failed to backup database: ' + e.message });
        }
      })());
      return deferredInteractionResponse(true);
    }

    if (name === 'status') {
      ctx.waitUntil(runStatusCommand(body, env));
      return deferredInteractionResponse();
    }

    if (name === 'snowday') {
      ctx.waitUntil(runSnowdayCommand(body, env));
      return deferredInteractionResponse();
    }

    if (name === 'calendar') {
      return interactionResponse(await runCalendarCommand(env, guildId));
    }

    if (name === 'history') {
      return interactionResponse(await runHistoryCommand(env, guildId));
    }

    if (name === 'districts') {
      ctx.waitUntil((async () => {
        const payload = await runDistrictsCommand(env, guildId);
        await updateInteractionOriginal(env, body.token, payload);
      })());
      return deferredInteractionResponse();
    }

    if (name === 'outages') {
      ctx.waitUntil((async () => {
        const payload = await runOutagesCommand(env, guildId);
        await updateInteractionOriginal(env, body.token, payload);
      })());
      return deferredInteractionResponse();
    }

    if (name === 'stats') {
      return interactionResponse(await runStatsCommand(env, guildId));
    }

    if (name === 'dankmemer') {
      ctx.waitUntil(runDankMemerCommand(body, env));
      return deferredInteractionResponse();
    }

    if (name === 'staffapplication') {
      const invokerId = getInvokerId(body);
      if (invokerId) {
        const hasApplied = await env.STATUS_KV.get(`staffapp_applied:${guildId}:${invokerId}`);
        if (hasApplied === 'true') {
          return interactionResponse({
            content: '❌ You have already submitted a staff application and cannot apply again.',
            flags: EPHEMERAL_FLAG
          });
        }
      }
      return jsonResponse({
        type: 9,
        data: {
          title: 'Staff Application',
          custom_id: 'modal_staff_apply',
          components: [
            {
              type: 1,
              components: [{
                type: 4, custom_id: 'staff_reason', style: 2, label: 'Why do you want to join the staff team?', required: true
              }]
            },
            {
              type: 1,
              components: [{
                type: 4, custom_id: 'staff_experience', style: 2, label: 'Do you have any prior experience?', required: true
              }]
            },
            {
              type: 1,
              components: [{
                type: 4, custom_id: 'staff_conflict', style: 2, label: 'How do you handle conflict?', required: true
              }]
            },
            {
              type: 1,
              components: [{
                type: 4, custom_id: 'staff_age', style: 1, label: 'What is your age?', required: true
              }]
            }
          ]
        }
      });
    }
  }

  if (body.type === 2 && body.data && body.data.name) {
    const tier = getCommandTier(await getConfig(env, guildId), body.data.name);
    if (tier === 'staff' && !(await canUseCommands(body.member, env, guildId))) {
      return interactionResponse({
        content: 'You do not have permission to use this bot command.',
        flags: EPHEMERAL_FLAG
      });
    }
  }

  if (body.type === 2 && body.data && body.data.name === 'health') {
    return interactionResponse(await runHealthCommand(env, guildId));
  }

  if (body.type === 2 && body.data && body.data.name === 'setupjoinlogs') {
    if (!memberIsAdmin(body.member)) {
      return interactionResponse({ content: '❌ Only users with Administrator permissions can use this command.', flags: EPHEMERAL_FLAG });
    }
    return interactionResponse(await runSetupJoinLogsCommand(body, env));
  }

  if (body.type === 2 && body.data && (body.data.name === 'emailchannel' || body.data.name === 'setupemailchannel')) {
    return interactionResponse(await runEmailChannelCommand(body, env));
  }

  if (body.type === 2 && body.data && (body.data.name === 'districtchannel' || body.data.name === 'setupdistrictchannel')) {
    return interactionResponse(await runDistrictChannelCommand(body, env));
  }

  if (body.type === 2 && body.data && (body.data.name === 'searchemails' || body.data.name === 'searchemail')) {
    return interactionResponse(await runSearchEmailsCommand(body, env));
  }

  if (body.type === 2 && body.data && body.data.name === POST_STATUS_COMMAND) {
    ctx.waitUntil(runPostStatusCommand(body, env));
    return deferredInteractionResponse();
  }

  if (body.type === 2 && body.data && (body.data.name === OVERRIDE_COMMAND || body.data.name === MANUAL_STATUS_COMMAND || body.data.name === 'manualstatus')) {
    ctx.waitUntil(runManualStatusCommand(body, env));
    return deferredInteractionResponse();
  }

  if (body.type === 2 && body.data && body.data.name === 'events') {
    ctx.waitUntil(runEventsCommand(body, env));
    return deferredInteractionResponse();
  }

  if (body.type === 2 && body.data && body.data.name === 'addroledm') {
    ctx.waitUntil(runAddRoleDmCommand(body, env));
    return deferredInteractionResponse();
  }

  if (body.type === 2 && body.data && body.data.name === 'dankstaffsetup') {
    ctx.waitUntil(runDankStaffSetupCommand(body, env));
    return deferredInteractionResponse();
  }

  if (body.type === 2 && body.data && body.data.name === 'staffappsetup') {
    ctx.waitUntil(runStaffAppSetupCommand(body, env));
    return deferredInteractionResponse();
  }

  if (body.type === 2 && body.data && (body.data.name === 'panel' || body.data.name === 'controlpanel' || body.data.name === 'chscontrols' || body.data.name === 'chscontrolls')) {
    ctx.waitUntil((async () => {
      try {
        const payload = await buildControlPanelPayload(env, guildId);
        await updateInteractionOriginal(env, body.token, payload);
      } catch (e) {
        console.error('panel command failed:', e);
        await updateInteractionOriginal(env, body.token, { content: '❌ Failed to load control panel: ' + e.message });
      }
    })());
    return deferredInteractionResponse(true);
  }

  if (body.type === 2 && body.data && body.data.name === 'refresh-panel') {
    ctx.waitUntil(handlePanelRefresh(body, env));
    return deferredInteractionResponse();
  }

  if (body.type === 2 && body.data && body.data.name === ANNOUNCE_COMMAND) {
    return jsonResponse({
      type: 9,
      data: {
        title: '📣 Post an Announcement',
        custom_id: 'modal_announce',
        components: [
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'input_announce_title',
              style: 1,
              label: 'Title',
              placeholder: 'e.g. Important Notice',
              max_length: 256,
              required: false
            }]
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'input_announce_body',
              style: 2,
              label: 'Message',
              placeholder: 'Type the full announcement here...',
              max_length: 3900,
              required: true
            }]
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'input_announce_footer',
              style: 1,
              label: 'Footer (optional)',
              placeholder: 'e.g. HCPSS Administration',
              max_length: 256,
              required: false
            }]
          }
        ]
      }
    });
  }

  // /mydata delete confirmation buttons.
  if (body.type === 3 && body.data && body.data.custom_id === 'mydata_delete_cancel') {
    return jsonResponse({
      type: 7,
      data: { content: '❎ Deletion cancelled. No data was removed.', components: [] }
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'btn_dank_apply') {
    return jsonResponse({
      type: 9,
      data: {
        title: 'Dank Memer Application',
        custom_id: 'modal_dank_apply',
        components: [
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'dank_firstname',
              style: 1,
              label: 'First Name',
              required: true
            }]
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'dank_lastname',
              style: 1,
              label: 'Last Name',
              required: true
            }]
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'dank_esignature',
              style: 1,
              label: 'E-signature',
              placeholder: 'Type your full name to sign',
              required: true
            }]
          }
        ]
      }
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'mydata_delete_confirm') {
    if (!memberIsAdmin(body.member)) {
      return interactionResponse({
        content: '❌ Only users with Administrator permissions can delete server data.',
        flags: EPHEMERAL_FLAG
      });
    }
    ctx.waitUntil((async () => {
      try {
        await purgeGuildData(env, guildId);
        await removeFromGuildIndex(env, guildId);
        await updateInteractionOriginal(env, body.token, {
          content: '🗑️ **All server data deleted.** Configuration, subscriber lists, calendar events, ' +
            'greeter records, and logs have been erased. Run `/setup` if you want to use the bot here again.',
          components: []
        });
      } catch (err) {
        console.error('Data deletion failed:', err);
        await updateInteractionOriginal(env, body.token, {
          content: `❌ **Data deletion failed:** ${err.message}. Please try again.`,
          components: []
        });
      }
    })());
    return jsonResponse({ type: 6 });
  }

  // Announcement request approve/deny buttons.
  // Approving or denying an announcement request is a staff action. The
  // buttons had no check, so anyone who could see the request channel could
  // approve or deny (and DM the requester) as if they were staff.
  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' &&
      /^annreq_(approve|deny)_/.test(body.data.custom_id) &&
      !(await canUseCommands(body.member, env, guildId))) {
    return interactionResponse({ content: '❌ Only staff can review announcement requests.', flags: EPHEMERAL_FLAG });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('annreq_approve_')) {
    const targetUserId = body.data.custom_id.replace('annreq_approve_', '');
    const staffId = getInvokerId(body);

    // Update the original message: mark approved, remove buttons.
    const originalMessage = body.message;
    const originalEmbed = originalMessage.embeds && originalMessage.embeds[0] ? originalMessage.embeds[0] : {};
    // Update the Status field to Approved
    const updatedFields = (Array.isArray(originalEmbed.fields) ? originalEmbed.fields : []).map(f =>
      f.name === '📊 Status' ? { name: '📊 Status', value: 'Approved ✅', inline: true } : f
    );
    const updatedEmbed = {
      ...originalEmbed,
      color: 0x2ECC71,
      fields: updatedFields,
      footer: {
        ...(originalEmbed.footer || {}),
        text: `Approved by <@${staffId}> · School Status`
      }
    };

    try {
      // Update the message in the staff channel
      await fetch(`https://discord.com/api/v10/channels/${originalMessage.channel_id}/messages/${originalMessage.id}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          embeds: [updatedEmbed],
          components: []
        })
      });
      // DM the requesting user (synchronous so it completes before we respond)
      await dmUser(env, targetUserId, '✅ **Your announcement request was approved.**');
      logAction(`📝 Announcement request approved by <@${staffId}> for user <@${targetUserId}>.`, { guildId: body.guild_id || '' });
    } catch (e) {
      console.error('Failed to approve announcement request:', e);
    }

    return jsonResponse({
      type: 7,
      data: {
        embeds: [updatedEmbed],
        components: []
      }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('annreq_deny_')) {
    const targetUserId = body.data.custom_id.replace('annreq_deny_', '');
    return jsonResponse({
      type: 9,
      data: {
        title: '❌ Deny Announcement Request',
        custom_id: `modal_annreq_deny_${targetUserId}`,
        components: [{
          type: 1,
          components: [{
            type: 4,
            custom_id: 'input_deny_reason',
            style: 2,
            label: 'Reason for denial',
            placeholder: 'Why is this request not approved?',
            max_length: 1000,
            required: true
          }]
        }]
      }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && (body.data.custom_id.startsWith('panel_') || body.data.custom_id.startsWith('cfg_owner_')) && body.data.custom_id !== 'panel_trigger_test_alert') {
    const isOwnerPanel = body.data.custom_id.startsWith('panel_owner_') || body.data.custom_id.startsWith('cfg_owner_');
    if (!isOwnerPanel && !(await canUseCommands(body.member, env, guildId))) {
      return interactionResponse({
        content: 'You do not have permission to use the control panel.',
        flags: EPHEMERAL_FLAG
      });
    }

    const response = await handlePanelComponent(body, env, ctx, guildId);
    if (response) return response;
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'panel_trigger_test_alert') {
    if (!(await canConfigure(body.member, env, guildId))) {
      return interactionResponse({
        content: '❌ You do not have permission to run scraper diagnostics.',
        flags: EPHEMERAL_FLAG
      });
    }
    return handleTestAlert(body, env, ctx, guildId);
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('greeter_role_select:')) {
    return await handleGreeterInteraction(body, env);
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'status_options_select') {
    const selected = Array.isArray(body.data.values) && body.data.values[0];
    const cfg = getEffectiveConfig(await getConfig(env, guildId));

    if (selected === 'status_opt_notification_roles') {
      return interactionResponse(buildMyPingsPanel(cfg, body.member));
    }

    if (selected === 'status_opt_weather_roles') {
      return interactionResponse(buildMyWeatherPingsPanel(cfg, body.member));
    }

    if (selected === 'status_opt_request_announcement') {
      const channelId = cfg.announcement_request_channel_id;
      if (!channelId) {
        return interactionResponse({
          content: '❌ No announcement request channel is configured in this server. An administrator can configure one in `/panel` under **Channels**.',
          flags: EPHEMERAL_FLAG
        });
      }
      return jsonResponse({
        type: 9,
        data: {
          title: '📝 Request an Announcement',
          custom_id: 'modal_requestannouncement',
          components: [
            {
              type: 1,
              components: [{
                type: 4,
                custom_id: 'input_request_summary',
                style: 2,
                label: 'Summary',
                placeholder: 'Brief summary of the announcement...',
                max_length: 1000,
                required: true
              }]
            },
            {
              type: 1,
              components: [{
                type: 4,
                custom_id: 'input_request_link',
                style: 1,
                label: 'Link to story (optional)',
                placeholder: 'https://example.com/story',
                max_length: 512,
                required: false
              }]
            }
          ]
        }
      });
    }

    if (selected === 'status_opt_snowday') {
      ctx.waitUntil(runSnowdayCommand(body, env));
      return deferredInteractionResponse();
    }

    if (selected === 'status_opt_calendar') {
      const payload = await runCalendarCommand(env, guildId);
      return interactionResponse({ ...payload, flags: EPHEMERAL_FLAG });
    }

    if (selected === 'status_opt_districts') {
      const payload = await runDistrictsCommand(env, guildId);
      return interactionResponse({ ...payload, flags: EPHEMERAL_FLAG });
    }

    if (selected === 'status_opt_outages' || selected === 'outages') {
      const payload = await runOutagesCommand(env, guildId);
      return interactionResponse({ ...payload, flags: EPHEMERAL_FLAG });
    }

    if (selected === 'status_opt_myschool') {
      const payload = await runMySchoolCommand(body, env);
      return interactionResponse({ ...payload, flags: EPHEMERAL_FLAG });
    }

    if (selected === 'status_opt_screenshot') {
      ctx.waitUntil(handleScreenshotInteraction(body, env));
      return deferredInteractionResponse();
    }

    return interactionResponse({
      content: '❌ Unknown option selected.',
      flags: EPHEMERAL_FLAG
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'role_toggle_select') {
    // Open to everyone — toggling only affects the user's own roles.
    const userId = getInvokerId(body);
    const statusKey = Array.isArray(body.data.values) && body.data.values[0];
    if (!userId || !statusKey) {
      return interactionResponse({ content: '❌ Could not determine your selection.', flags: EPHEMERAL_FLAG });
    }

    const cfg = getEffectiveConfig(await getConfig(env, guildId));

    // "My notification roles" opens the per-user panel with real checkmarks.
    if (statusKey === MY_PINGS_VALUE) {
      return interactionResponse(buildMyPingsPanel(cfg, body.member));
    }

    const roleId = cfg.status_ping_roles && cfg.status_ping_roles[statusKey];
    if (!roleId) {
      return interactionResponse({
        content: '❌ No notification role is configured for that status anymore.',
        flags: EPHEMERAL_FLAG
      });
    }

    const label = ALL_STATUS_LABELS[statusKey] || statusKey;
    const hasRole = body.member && Array.isArray(body.member.roles) && body.member.roles.includes(roleId);

    // Removing is destructive-ish (you stop getting pinged), so warn first.
    if (hasRole) {
      return interactionResponse({
        content: `⚠️ You already have <@&${roleId}>.\n\n` +
                 `Removing it means you'll **no longer be pinged** when **${label}** is announced. Remove it?`,
        components: [{
          type: 1,
          components: [
            { type: 2, style: 4, label: 'Yes, remove it', custom_id: `role_remove_confirm:${statusKey}` },
            { type: 2, style: 2, label: 'Keep it', custom_id: 'role_remove_cancel' }
          ]
        }],
        flags: EPHEMERAL_FLAG
      });
    }

    // Normal Operations is the everyday status — this role gets pinged on
    // every scheduled post, so make sure the user knows what they're opting into.
    if (statusKey === 'normal_operations') {
      return interactionResponse({
        content: `⚠️ **Heads up:** **${label}** is the everyday status. ` +
                 `Picking this role means you'll most likely get pinged **every day**, on every scheduled status post — not just when something changes. Add it anyway?`,
        components: [{
          type: 1,
          components: [
            { type: 2, style: 4, label: 'Add it anyway', custom_id: `role_add_confirm:${statusKey}` },
            { type: 2, style: 2, label: 'Never mind', custom_id: 'role_add_cancel' }
          ]
        }],
        flags: EPHEMERAL_FLAG
      });
    }

    const resp = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}/roles/${roleId}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'X-Audit-Log-Reason': 'Self-service HCPSS notification role toggle'
      }
    });
    if (!resp.ok) {
      return interactionResponse({
        content: `❌ Couldn't update your roles (Discord error ${resp.status}). ` +
                 `The bot needs the **Manage Roles** permission, and its role must be above the notification roles in the role list.`,
        flags: EPHEMERAL_FLAG
      });
    }

    return interactionResponse({
      content: `🔔 Added <@&${roleId}> — you'll be pinged when **${label}** is announced.`,
      flags: EPHEMERAL_FLAG
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'role_add_cancel') {
    return jsonResponse({
      type: 7,
      data: { content: '👍 No role added — your notifications are unchanged.', components: [] }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('role_add_confirm:')) {
    const statusKey = body.data.custom_id.slice('role_add_confirm:'.length);
    const userId = getInvokerId(body);
    if (!userId || !statusKey) {
      return interactionResponse({ content: '❌ Could not determine your selection.', flags: EPHEMERAL_FLAG });
    }

    const cfg = getEffectiveConfig(await getConfig(env, guildId));
    const roleId = cfg.status_ping_roles && cfg.status_ping_roles[statusKey];
    if (!roleId) {
      return jsonResponse({
        type: 7,
        data: { content: '❌ No notification role is configured for that status anymore.', components: [] }
      });
    }

    const resp = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}/roles/${roleId}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'X-Audit-Log-Reason': 'Self-service HCPSS notification role toggle'
      }
    });
    if (!resp.ok) {
      return jsonResponse({
        type: 7,
        data: {
          content: `❌ Couldn't update your roles (Discord error ${resp.status}). ` +
                   `The bot needs the **Manage Roles** permission, and its role must be above the notification roles in the role list.`,
          components: []
        }
      });
    }

    const label = ALL_STATUS_LABELS[statusKey] || statusKey;
    return jsonResponse({
      type: 7,
      data: { content: `🔔 Added <@&${roleId}> — you'll be pinged when **${label}** is announced.`, components: [] }
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'my_pings_select') {
    // Open to everyone — syncing only affects the user's own roles.
    const cfg = getEffectiveConfig(await getConfig(env, guildId));
    const data = await handleMyPingsSubmit(body, env, guildId, cfg);
    return jsonResponse({ type: 7, data });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'my_weather_pings_select') {
    // Open to everyone — syncing only affects the user's own roles.
    const cfg = getEffectiveConfig(await getConfig(env, guildId));
    const data = await handleMyWeatherPingsSubmit(body, env, guildId, cfg);
    return jsonResponse({ type: 7, data });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'role_remove_cancel') {
    return jsonResponse({
      type: 7,
      data: { content: '👍 Kept it — your notifications are unchanged.', components: [] }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('role_remove_confirm:')) {
    const statusKey = body.data.custom_id.slice('role_remove_confirm:'.length);
    const userId = getInvokerId(body);
    if (!userId || !statusKey) {
      return interactionResponse({ content: '❌ Could not determine your selection.', flags: EPHEMERAL_FLAG });
    }

    const cfg = getEffectiveConfig(await getConfig(env, guildId));
    const roleId = cfg.status_ping_roles && cfg.status_ping_roles[statusKey];
    if (!roleId) {
      return jsonResponse({
        type: 7,
        data: { content: '❌ No notification role is configured for that status anymore.', components: [] }
      });
    }

    const resp = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}/roles/${roleId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'X-Audit-Log-Reason': 'Self-service HCPSS notification role toggle'
      }
    });
    if (!resp.ok) {
      return jsonResponse({
        type: 7,
        data: {
          content: `❌ Couldn't update your roles (Discord error ${resp.status}). ` +
                   `The bot needs the **Manage Roles** permission, and its role must be above the notification roles in the role list.`,
          components: []
        }
      });
    }

    const label = ALL_STATUS_LABELS[statusKey] || statusKey;
    return jsonResponse({
      type: 7,
      data: { content: `🔕 Removed <@&${roleId}> — you'll no longer be pinged for **${label}**.`, components: [] }
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'dm_subscribe') {
    // Open to everyone — shows current subscription status and prompts whether to change it.
    const userId = getInvokerId(body);
    if (!userId) {
      return interactionResponse({ content: '❌ Could not determine your user ID.', flags: EPHEMERAL_FLAG });
    }

    const subs = await getSubscribers(env, guildId);
    const isSubbed = subs.includes(userId);

    if (isSubbed) {
      return interactionResponse({
        content: '🔔 **DM Notifications: You are currently SUBSCRIBED**\n\n' +
                 "You are currently set to receive a direct message whenever the HCPSS operating status changes (e.g. 2-hour delays, closures, early dismissals).\n" +
                 '*(DMs are only sent on actual status changes, not on daily scheduled reposts.)*\n\n' +
                 'Would you like to **unsubscribe** from DM notifications?',
        components: [{
          type: 1,
          components: [
            { type: 2, style: 4, label: 'Unsubscribe from DMs', custom_id: 'dm_sub_toggle:off', emoji: { name: '🔕' } },
            { type: 2, style: 2, label: 'Keep Subscribed', custom_id: 'dm_sub_cancel', emoji: { name: '✅' } }
          ]
        }],
        flags: EPHEMERAL_FLAG
      });
    }

    return interactionResponse({
      content: '🔕 **DM Notifications: You are currently NOT SUBSCRIBED**\n\n' +
               "If you subscribe, the bot will automatically send you a direct message whenever the HCPSS operating status changes (delays, closures, early dismissals).\n\n" +
               'Would you like to **subscribe** to DM notifications?',
      components: [{
        type: 1,
        components: [
          { type: 2, style: 3, label: 'Subscribe to DMs', custom_id: 'dm_sub_toggle:on', emoji: { name: '🔔' } },
          { type: 2, style: 2, label: 'No Thanks', custom_id: 'dm_sub_cancel' }
        ]
      }],
      flags: EPHEMERAL_FLAG
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'dm_sub_cancel') {
    return jsonResponse({
      type: 7,
      data: { content: '👍 Your DM notification preferences were kept unchanged.', components: [] }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('dm_sub_toggle:')) {
    const action = body.data.custom_id.slice('dm_sub_toggle:'.length);
    const userId = getInvokerId(body);
    if (!userId) {
      return interactionResponse({ content: '❌ Could not determine your user ID.', flags: EPHEMERAL_FLAG });
    }

    const wantSub = action === 'on';
    const result = await setSubscriber(env, guildId, userId, wantSub);
    if (wantSub && result.full) {
      return jsonResponse({
        type: 7,
        data: { content: '❌ The subscriber list for this server is full.', components: [] }
      });
    }

    return jsonResponse({
      type: 7,
      data: {
        content: wantSub
          ? "🔔 **Subscribed!** I'll DM you whenever the HCPSS operating status changes (not on every scheduled repost). Make sure DMs from this server's members are enabled in your Discord privacy settings."
          : '🔕 **Unsubscribed.** You will no longer receive DMs when the operating status changes.',
        components: []
      }
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'btn_status_screenshot') {
    ctx.waitUntil(handleScreenshotInteraction(body, env));
    return deferredInteractionResponse();
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'check_again') {
    // Building the private view scrapes live pages and can outrun Discord's
    // 3-second interaction deadline — ack immediately, then edit the reply.
    ctx.waitUntil((async () => {
      // Check Again scrapes live pages, so it stamps its own check time.
      const builtStatus = await buildStatusPayload(env, { footer: 'School Status - Only you can see this', guildId, checkedAt: new Date() });
      await updateInteractionOriginal(env, body.token, {
        content: '',
        embeds: builtStatus.payload.embeds
      });
      // If this member's re-check just revealed a status change, push the
      // channel posts out now instead of waiting for the next poll.
      await maybePushMemberCheckChange(env, builtStatus, guildId);
    })());
    return deferredInteractionResponse();
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'setup_cancel') {
    if (!memberIsAdmin(body.member)) {
      return interactionResponse({
        content: '❌ Only users with Administrator permissions can interact with setup.',
        flags: EPHEMERAL_FLAG
      });
    }
    return jsonResponse({
      type: 7,
      data: {
        content: '❌ Setup cancelled.',
        components: []
      }
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'setup_proceed_anyway') {
    if (!memberIsAdmin(body.member)) {
      return interactionResponse({
        content: '❌ Only users with Administrator permissions can interact with setup.',
        flags: EPHEMERAL_FLAG
      });
    }
    return jsonResponse({
      type: 7,
      data: {
        content: '⚙️ **School Status Setup (Force Rerun) — Step 1 of 3**\n\nWhich channel should the bot post **system logs and the control panel** to?',
        components: [
          {
            type: 1,
            components: [
              {
                type: 8,
                custom_id: 'setup_select_log_channel_force',
                placeholder: 'Select logging channel',
                min_values: 1,
                max_values: 1,
                channel_types: [0, 5]
              }
            ]
          }
        ]
      }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' &&
      (body.data.custom_id.startsWith('setup_select_log_channel') ||
       body.data.custom_id.startsWith('setup_alert:') ||
       body.data.custom_id.startsWith('setup_staff:') ||
       body.data.custom_id.startsWith('setup_skipstaff:'))) {
    if (!memberIsAdmin(body.member)) {
      return interactionResponse({
        content: '❌ Only users with Administrator permissions can complete the setup.',
        flags: EPHEMERAL_FLAG
      });
    }

    const setupId = body.data.custom_id;
    const selected = Array.isArray(body.data.values) && body.data.values[0];

    // Step 1 → 2: log channel chosen, ask for the alerts channel.
    if (setupId === 'setup_select_log_channel' || setupId === 'setup_select_log_channel_force') {
      if (setupId === 'setup_select_log_channel') {
        const setupDone = await env.STATUS_KV.get(`setup_done:${guildId}`);
        if (setupDone === 'true') {
          return interactionResponse({
            content: '❌ The `/setup` command has already been run in this server.',
            flags: EPHEMERAL_FLAG
          });
        }
      }
      if (!selected) {
        return interactionResponse({ content: '❌ No channel was selected.', flags: EPHEMERAL_FLAG });
      }
      return setupAlertChannelStep(selected);
    }

    // Step 2 → 3: alerts channel chosen, ask for the staff role.
    if (setupId.startsWith('setup_alert:')) {
      const logChannelId = setupId.slice('setup_alert:'.length);
      if (!selected) {
        return interactionResponse({ content: '❌ No channel was selected.', flags: EPHEMERAL_FLAG });
      }
      return setupStaffRoleStep(logChannelId, selected);
    }

    // Step 3: staff role chosen (or skipped) — finalize.
    const bits = setupId.split(':');
    const logChannelId = bits[1];
    const alertChannelId = bits[2];
    const staffRoleId = setupId.startsWith('setup_staff:') ? (selected || null) : null;
    if (!logChannelId || !alertChannelId) {
      return interactionResponse({ content: '❌ Setup state was lost — please run `/setup` again.', flags: EPHEMERAL_FLAG });
    }
    return handleSetupFinalize(body, env, ctx, guildId, logChannelId, alertChannelId, staffRoleId);
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'cfg_general_action_select') {
    if (!(await canConfigure(body.member, env, guildId))) {
      return interactionResponse({
        content: 'You do not have permission to configure this bot.',
        flags: EPHEMERAL_FLAG
      });
    }

    const action = Array.isArray(body.data.values) && body.data.values[0];

    if (action === 'set_footer') {
      const config = await getConfig(env, guildId);
      const currentFooter = config.alert_embed_footer || '';
      return jsonResponse({
        type: 9,
        data: {
          title: 'Set Embed Footer Text',
          custom_id: 'modal_set_footer',
          components: [{
            type: 1,
            components: [{
              type: 4,
              custom_id: 'input_footer',
              style: 2,
              label: 'Custom Footer (or default)',
              placeholder: 'Howard County Public School System Daily Monitor',
              value: currentFooter,
              min_length: 1,
              max_length: 1000,
              required: true
            }]
          }]
        }
      });
    }

    if (action === 'to_schedule') {
      await env.STATUS_KV.put(`panel_page:${guildId}`, 'config_schedule');
      const payload = await buildControlPanelPayload(env, guildId);
      return jsonResponse({ type: 7, data: payload });
    }

    if (action === 'to_toggles') {
      await env.STATUS_KV.put(`panel_page:${guildId}`, 'config_toggles');
      const payload = await buildControlPanelPayload(env, guildId);
      return jsonResponse({ type: 7, data: payload });
    }

    return interactionResponse({ content: '❌ Unknown action.', flags: EPHEMERAL_FLAG });
  }

  // Join-log review buttons are staff actions (they grant roles, set
  // nicknames, and DM members), but had no permission check: anyone who could
  // see the join-log channel could approve themselves or anyone else. The
  // member-side buttons (join_userfill_start_, join_wrong_) live in DMs and
  // stay open.
  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' &&
      /^join_(bot|fill|ask|approve|deny)_/.test(body.data.custom_id) &&
      !(await canUseCommands(body.member, env, guildId))) {
    return interactionResponse({ content: '❌ You do not have permission to review join logs.', flags: EPHEMERAL_FLAG });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_bot_')) {
    const parts = body.data.custom_id.split('_');
    const targetUserId = parts[2];
    const originalMessage = body.message;
    const embed = (originalMessage && originalMessage.embeds && originalMessage.embeds[0]) ? originalMessage.embeds[0] : {};
    const updatedEmbed = {
      ...embed,
      description: `User: <@${targetUserId}>\n\n**Status:** Marked as Bot (skipped information)`,
      color: 0x57F287
    };

    ctx.waitUntil((async () => {
      try {
        const rolesResp = await fetch(`https://discord.com/api/v10/guilds/${guildId}/roles`, {
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
        });
        if (rolesResp.ok) {
          const roles = await rolesResp.json();
          const botRole = roles.find(r => {
            const name = (r.name || '').toLowerCase();
            return name === 'bot' || name === 'bots' || name === 'bot role' || name === 'bot rules' || name === 'bots role';
          });
          if (botRole) {
            await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${targetUserId}/roles/${botRole.id}`, {
              method: 'PUT',
              headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
            });
          }
        }
      } catch (err) {
        console.error('Failed to assign bot role in join_bot_:', err);
      }
    })());

    return jsonResponse({
      type: 7,
      data: {
        embeds: [updatedEmbed],
        components: []
      }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_fill_')) {
    const parts = body.data.custom_id.split('_');
    const userId = parts[2];
    const giveRole = parts[3];

    return jsonResponse({
      type: 9,
      data: {
        title: 'Fill User Information',
        custom_id: `join_modal_${userId}_${giveRole}`,
        components: [
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'user_name',
              label: 'Set name',
              style: 1,
              required: true
            }]
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'user_email',
              label: 'Email',
              style: 1,
              required: true
            }]
          },
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'user_school',
              label: 'School',
              style: 1,
              required: true
            }]
          }
        ]
      }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_ask_')) {
    const parts = body.data.custom_id.split('_');
    const userId = parts[2];
    const giveRole = parts[3];

    ctx.waitUntil((async () => {
      try {
        const dmChannelResp = await fetch('https://discord.com/api/v10/users/@me/channels', {
          method: 'POST',
          headers: {
            Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ recipient_id: userId })
        });
        if (!dmChannelResp.ok) return;
        const dmChannel = await dmChannelResp.json();

        await fetch(`https://discord.com/api/v10/channels/${dmChannel.id}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            content: "Hello! The server staff needs you to fill out some information before you can fully join. Please click the button below to get started.",
            components: [{
              type: 1,
              components: [{
                type: 2,
                style: 1,
                label: 'Fill Information',
                custom_id: `join_userfill_start_${guildId}_${giveRole}`
              }]
            }]
          })
        });
      } catch (err) {
        console.error('Failed to send ask DM', err);
      }
    })());

    return interactionResponse({ content: 'DM sent to the user asking them to fill out their info.', flags: EPHEMERAL_FLAG });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_userfill_start_')) {
    const parts = body.data.custom_id.split('_');
    const targetGuildId = parts[3];
    const giveRole = parts[4];
    
    return jsonResponse({
      type: 9,
      data: {
        title: 'Fill Your Information',
        custom_id: `join_user_submit_${targetGuildId}_${giveRole}`,
        components: [
          { type: 1, components: [{ type: 4, custom_id: 'user_name', label: 'Set name', style: 1, required: true }] },
          { type: 1, components: [{ type: 4, custom_id: 'user_email', label: 'Email', style: 1, required: true }] },
          { type: 1, components: [{ type: 4, custom_id: 'user_school', label: 'School', style: 1, required: true }] }
        ]
      }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_wrong_')) {
    const parts = body.data.custom_id.split('_');
    const targetGuildId = parts[2];
    
    return jsonResponse({
      type: 9,
      data: {
        title: 'Submit Corrections',
        custom_id: `join_correction_submit_${targetGuildId}`,
        components: [
          { type: 1, components: [{ type: 4, custom_id: 'user_name', label: 'Set name', style: 1, required: true }] },
          { type: 1, components: [{ type: 4, custom_id: 'user_email', label: 'Email', style: 1, required: true }] },
          { type: 1, components: [{ type: 4, custom_id: 'user_school', label: 'School', style: 1, required: true }] }
        ]
      }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_approve_')) {
    const parts = body.data.custom_id.split('_');
    const targetUserId = parts[2];
    const giveRole = parts[3];

    const embed = body.message.embeds && body.message.embeds[0];
    let nameToSet = '';
    if (embed && embed.description) {
      const nameMatch = embed.description.match(/\*\*Set name:\*\* (.*)/);
      if (nameMatch && nameMatch[1]) nameToSet = nameMatch[1].trim();
    }

    ctx.waitUntil((async () => {
      try {
        await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${targetUserId}/roles/${giveRole}`, {
          method: 'PUT',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
        });
        // Also remove the configured remove role (e.g. Unverified), if any.
        try {
          const rawJoinLogs = await env.STATUS_KV.get(`joinlogs_config:${guildId}`);
          const removeRole = rawJoinLogs ? JSON.parse(rawJoinLogs).removeRole : null;
          if (removeRole && removeRole !== giveRole) {
            await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${targetUserId}/roles/${removeRole}`, {
              method: 'DELETE',
              headers: {
                Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
                'X-Audit-Log-Reason': 'Join info approved: unverified role removed'
              }
            }).catch(() => {});
          }
        } catch {}
        if (nameToSet) {
          await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${targetUserId}`, {
            method: 'PATCH',
            headers: { 
              Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ nick: nameToSet })
          });
        }
      } catch (err) {
        console.error('Failed to update member from approve', err);
      }
    })());

    const updatedEmbed = {
      ...embed,
      title: '✅ User Submitted Info (Approved)',
      color: 0x00FF00
    };
    return jsonResponse({
      type: 7,
      data: { embeds: [updatedEmbed], components: [] }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_deny_')) {
    const embed = body.message.embeds && body.message.embeds[0];
    const updatedEmbed = {
      ...embed,
      title: '❌ User Submitted Info (Denied)',
      color: 0xFF0000
    };
    return jsonResponse({
      type: 7,
      data: { embeds: [updatedEmbed], components: [] }
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'music_btn_join') {
    const invokerId = getInvokerId(body);
    ctx.waitUntil((async () => {
      try {
        const config = await getConfig(env, guildId);
        const channelId = body.channel_id;
        const targetVc = config.music_vc_id || '';
        const resp = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: `GREET_BOT_COMMAND: JOIN ${invokerId} ${targetVc}` })
        });
        const msg = await resp.json();
        if (msg.id) {
          await new Promise(r => setTimeout(r, 1000));
          await fetch(`https://discord.com/api/v10/channels/${channelId}/messages/${msg.id}`, {
            method: 'DELETE', headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
          }).catch(() => {});
        }
      } catch (e) {
        console.error('Failed to dispatch GREET_BOT_COMMAND: JOIN', e);
      }
    })());

    return interactionResponse({
      content: '🎙️ Requesting our bot to join voice...',
      flags: EPHEMERAL_FLAG
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'music_btn_normal') {
    const invokerId = getInvokerId(body);
    ctx.waitUntil((async () => {
      try {
        const channelId = body.channel_id;
        const resp = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: `GREET_BOT_COMMAND: PLAY_NORMAL ${invokerId}` })
        });
        const msg = await resp.json();
        if (msg.id) {
          await new Promise(r => setTimeout(r, 1000));
          await fetch(`https://discord.com/api/v10/channels/${channelId}/messages/${msg.id}`, {
            method: 'DELETE', headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
          }).catch(() => {});
        }
      } catch (err) {
        console.error('Failed to dispatch GREET_BOT_COMMAND: PLAY_NORMAL', err);
      }
    })());

    return interactionResponse({
      content: '▶️ Starting the normal 24/7 playlist on our bot...',
      flags: EPHEMERAL_FLAG
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'music_btn_song') {
    const config = await getConfig(env, guildId);
    const requiredRole = config.music_role_id;
    if (requiredRole && body.member && Array.isArray(body.member.roles) && !body.member.roles.includes(requiredRole)) {
      if (!memberIsAdmin(body.member)) {
        return interactionResponse({
          content: `❌ You need the <@&${requiredRole}> role to use this button.`,
          flags: EPHEMERAL_FLAG
        });
      }
    }
    return jsonResponse({
      type: 9,
      data: {
        title: 'Play a Song',
        custom_id: 'modal_music_song',
        components: [
          {
            type: 1,
            components: [{
              type: 4,
              custom_id: 'input_music_link',
              style: 1,
              label: 'Spotify Link',
              placeholder: 'Paste a link to a song or playlist...',
              required: true
            }]
          }
        ]
      }
    });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'music_btn_skip') {
    ctx.waitUntil((async () => {
      try {
        const channelId = body.channel_id;
        await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: `GREET_BOT_COMMAND: SKIP` })
        });
      } catch (err) {
        console.error('Failed to dispatch GREET_BOT_COMMAND: SKIP', err);
      }
    })());
    return interactionResponse({ content: '⏭️ Skipping current track...', flags: EPHEMERAL_FLAG });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'music_btn_pause') {
    ctx.waitUntil((async () => {
      try {
        const channelId = body.channel_id;
        await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: `GREET_BOT_COMMAND: PAUSE` })
        });
      } catch (err) {
        console.error('Failed to dispatch GREET_BOT_COMMAND: PAUSE', err);
      }
    })());
    return interactionResponse({ content: '⏸️ Paused playback...', flags: EPHEMERAL_FLAG });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'music_btn_resume') {
    ctx.waitUntil((async () => {
      try {
        const channelId = body.channel_id;
        await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: `GREET_BOT_COMMAND: RESUME` })
        });
      } catch (err) {
        console.error('Failed to dispatch GREET_BOT_COMMAND: RESUME', err);
      }
    })());
    return interactionResponse({ content: '▶️ Resumed playback...', flags: EPHEMERAL_FLAG });
  }

  if (body.type === 3 && body.data && body.data.custom_id === 'music_btn_leave') {
    ctx.waitUntil((async () => {
      try {
        const channelId = body.channel_id;
        const resp = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: `GREET_BOT_COMMAND: TOGGLE_VOICE LEAVE` })
        });
        const msg = await resp.json();
        if (msg.id) {
          await new Promise(r => setTimeout(r, 1000));
          await fetch(`https://discord.com/api/v10/channels/${channelId}/messages/${msg.id}`, {
            method: 'DELETE', headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
          }).catch(() => {});
        }
      } catch (err) {
        console.error('Failed to dispatch GREET_BOT_COMMAND: TOGGLE_VOICE LEAVE', err);
      }
    })());
    return interactionResponse({ content: '🚪 Disconnecting from voice...', flags: EPHEMERAL_FLAG });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && (body.data.custom_id.startsWith('dank_approve:') || body.data.custom_id.startsWith('dank_disapprove:') || body.data.custom_id.startsWith('staff_approve:') || body.data.custom_id.startsWith('staff_disapprove:'))) {
    if (!(await canUseCommands(body.member, env, guildId))) {
      return interactionResponse({ content: '❌ You do not have permission to review applications.', flags: EPHEMERAL_FLAG });
    }

    const isStaffApp = body.data.custom_id.startsWith('staff_');
    const isApprove = body.data.custom_id.includes('_approve:');
    const targetUserId = body.data.custom_id.split(':')[1];
    
    // Disable components
    const currentMessage = body.message;
    const newComponents = currentMessage.components ? JSON.parse(JSON.stringify(currentMessage.components)) : [];
    if (newComponents.length > 0 && newComponents[0].components) {
      newComponents[0].components.forEach(c => c.disabled = true);
    }
    
    // Update the message so buttons are disabled
    ctx.waitUntil(fetch(`https://discord.com/api/v10/channels/${body.channel_id}/messages/${body.message.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        content: `Application **${isApprove ? 'APPROVED' : 'DISAPPROVED'}** by <@${getInvokerId(body)}>`,
        components: newComponents
      })
    }));

    // Send DM
    const dmChannelResp = await fetch('https://discord.com/api/v10/users/@me/channels', {
      method: 'POST',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ recipient_id: targetUserId })
    });

    let dmSuccess = false;
    if (dmChannelResp.ok) {
      const dmChannel = await dmChannelResp.json();
      let dmContent = '';
      if (isApprove) {
        if (isStaffApp) {
          dmContent = '🎉 **Congratulations!** Your Staff application has been **approved**!\n\nWelcome to the CHS Network staff team!';
        } else {
          dmContent = '🎉 **Congratulations!** Your Dank Memer application has been **approved**!\n\n' +
                      'You now have access to the Dank Memer features in the CHS Network server. ' +
                      'Please make sure you continue to follow all the terms and rules you agreed to.\n\n' +
                      'Head over to <#1523866788096376982> to start playing and having fun!';
        }
      } else {
        if (isStaffApp) {
          dmContent = '❌ **Application Update:** We regret to inform you that your Staff application has been **disapproved**.\n\n' +
                      'You cannot reapply at this time, but we appreciate your interest in helping the server. ' +
                      'If you have any questions, please open a ticket in <#1524207124354433155>.';
        } else {
          dmContent = '❌ **Application Update:** We regret to inform you that your Dank Memer application has been **disapproved**.\n\n' +
                      'Unfortunately, you cannot use the application command again. ' +
                      'However, if you believe this was a mistake or you wish to appeal this decision, ' +
                      'please open a ticket in <#1524207124354433155> to speak with a staff member.';
        }
      }

      const msgResp = await fetch(`https://discord.com/api/v10/channels/${dmChannel.id}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ content: dmContent })
      });
      if (msgResp.ok) dmSuccess = true;
    }

    // Add role if approved
    if (isApprove) {
      const roleKey = isStaffApp ? `staffapp_role:${guildId}` : `dank_role:${guildId}`;
      const roleId = await env.STATUS_KV.get(roleKey);
      if (roleId) {
        await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${targetUserId}/roles/${roleId}`, {
          method: 'PUT',
          headers: {
            Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
            'X-Audit-Log-Reason': 'Application approved'
          }
        });
      }
    }

    return jsonResponse({
      type: 7,
      data: {
        content: `Application **${isApprove ? 'APPROVED' : 'DISAPPROVED'}** by <@${getInvokerId(body)}>.${dmSuccess ? ' DM sent to user.' : ' Failed to send DM.'}`,
        components: newComponents
      }
    });
  }

  if (body.type === 3 && body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('cfg_')) {
    if (!(await canConfigure(body.member, env, guildId))) {
      return interactionResponse({
        content: 'You do not have permission to configure this bot.',
        flags: EPHEMERAL_FLAG
      });
    }

    const freshConfig = await applyConfigUpdate(body, env);
    const cfgCustomId = body.data.custom_id;
    let pageHint = null;
    if (cfgCustomId.startsWith('cfg_schedpick_')) pageHint = 'config_schedule_add';
    else if (cfgCustomId === 'cfg_schedremove_select') pageHint = 'config_schedule';
    const payload = await buildControlPanelPayload(env, guildId, freshConfig, pageHint);
    return jsonResponse({
      type: 7,
      data: payload
    });
  }

  return interactionResponse({
    content: 'Interaction received.',
    flags: EPHEMERAL_FLAG
  });
}
