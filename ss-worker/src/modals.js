// Modal submit handlers: announce, embed color/footer, calendar events, and
// status overrides. Split out of interactions.js.

import { EPHEMERAL_FLAG, STATUS_LABELS } from './constants.js';
import {
  jsonResponse,
  interactionResponse,
  getModalInputValue,
  getInvokerId,
  dmUser
} from './discord.js';
import {
  getConfig,
  setConfig,
  canUseCommands,
  canConfigure,
  setOverride
} from './config.js';
import { buildControlPanelPayload } from './panel.js';
import { logAction } from './actionlog.js';
import { doCheckAndPost } from './check.js';
import { putCalendarEvent, deleteCalendarEvent } from './calendar.js';
import { dispatchVoiceAnnouncement } from './voice.js';

export async function handleModalSubmit(body, env, ctx, guildId) {
  if (body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_modal_')) {
    // The staff "fill in information" modal grants a role; check the
    // submitter too, not only the button that opened it.
    if (!(await canUseCommands(body.member, env, guildId))) {
      return interactionResponse({ content: '❌ You do not have permission to review join logs.', flags: EPHEMERAL_FLAG });
    }
    const parts = body.data.custom_id.split('_');
    const targetUserId = parts[2];
    const giveRole = parts[3];

    const name = getModalInputValue(body, 'user_name') || '';
    const email = getModalInputValue(body, 'user_email') || '';
    const school = getModalInputValue(body, 'user_school') || '';

    // We must return a type 7 (UPDATE_MESSAGE) response to clear the button
    // and update the embed, then we process the role assignment in the background.
    const originalMessage = body.message;
    const embed = (originalMessage.embeds && originalMessage.embeds[0]) ? originalMessage.embeds[0] : {};
    
    // Create an updated embed
    const updatedEmbed = {
      ...embed,
      description: `User: <@${targetUserId}>\n\n**Set name:** ${name}\n**Email:** ${email}\n**School:** ${school}`
    };

    ctx.waitUntil((async () => {
      try {
        // 1. Add the give role
        await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${targetUserId}/roles/${giveRole}`, {
          method: 'PUT',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
        });

        // 1b. Remove the configured remove role (e.g. Unverified), if any.
        // Read from the joinlogs config so staff can change it without
        // re-running setup; a missing/failed removal never blocks the rest.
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

        // 2. Set the nickname if a name was provided
        if (name) {
          await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${targetUserId}`, {
            method: 'PATCH',
            headers: { 
              Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ nick: name })
          });
        }

        // 3. Send confirmation DM
        const dmChannelResp = await fetch('https://discord.com/api/v10/users/@me/channels', {
          method: 'POST',
          headers: {
            Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ recipient_id: targetUserId })
        });
        if (dmChannelResp.ok) {
          const dmChannel = await dmChannelResp.json();
          await fetch(`https://discord.com/api/v10/channels/${dmChannel.id}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              content: `Hello! A staff member has set your server information:\n\n**Name:** ${name}\n**Email:** ${email}\n**School:** ${school}\n\nIf this is correct, you do not need to reply to this message. If it is incorrect, please click the button below.`,
              components: [{
                type: 1,
                components: [{
                  type: 2,
                  style: 4, // Danger/Red
                  label: 'Incorrect',
                  custom_id: `join_wrong_${guildId}`
                }]
              }]
            })
          });
        } else {
          console.log(`Could not DM user ${targetUserId}, their DMs might be closed.`);
        }
      } catch (err) {
        console.error('Failed to update member in join logs modal', err);
      }
    })());

    return jsonResponse({
      type: 7, // UPDATE_MESSAGE
      data: {
        embeds: [updatedEmbed],
        components: [] // Clear the buttons
      }
    });
  }

  if (body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_user_submit_')) {
    const parts = body.data.custom_id.split('_');
    const targetGuildId = parts[3];
    const giveRole = parts[4];
    
    const userId = getInvokerId(body);
    const name = getModalInputValue(body, 'user_name') || '';
    const email = getModalInputValue(body, 'user_email') || '';
    const school = getModalInputValue(body, 'user_school') || '';

    ctx.waitUntil((async () => {
      try {
        const rawJoinLogs = await env.STATUS_KV.get(`joinlogs_config:${targetGuildId}`);
        if (rawJoinLogs) {
          const joinlogs = JSON.parse(rawJoinLogs);
          const channelId = joinlogs.channel;
          const pingRole = joinlogs.pingRole;
          
          await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              content: pingRole ? `<@&${pingRole}> (User submitted info for review)` : '(User submitted info for review)',
              embeds: [{
                title: 'User Submitted Info for Review',
                description: `User: <@${userId}>\n\n**Set name:** ${name}\n**Email:** ${email}\n**School:** ${school}`,
                color: 0xFFA500
              }],
              components: [{
                type: 1,
                components: [
                  { type: 2, style: 3, label: 'Approve', custom_id: `join_approve_${userId}_${giveRole}` },
                  { type: 2, style: 4, label: 'Deny', custom_id: `join_deny_${userId}_${giveRole}` }
                ]
              }]
            })
          });
        }
      } catch (err) {
        console.error('Failed to post user submission', err);
      }
    })());

    return interactionResponse({ content: 'Your information has been sent to the server staff for review!', flags: EPHEMERAL_FLAG });
  }

  if (body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('join_correction_submit_')) {
    const parts = body.data.custom_id.split('_');
    const targetGuildId = parts[3];
    
    const userId = getInvokerId(body);
    const name = getModalInputValue(body, 'user_name') || '';
    const email = getModalInputValue(body, 'user_email') || '';
    const school = getModalInputValue(body, 'user_school') || '';

    ctx.waitUntil((async () => {
      try {
        const rawJoinLogs = await env.STATUS_KV.get(`joinlogs_config:${targetGuildId}`);
        if (rawJoinLogs) {
          const joinlogs = JSON.parse(rawJoinLogs);
          const channelId = joinlogs.channel;
          const pingRole = joinlogs.pingRole;
          
          await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              content: pingRole ? `<@&${pingRole}> (User correction submitted)` : '(User correction submitted)',
              embeds: [{
                title: 'User Information Correction',
                description: `User: <@${userId}> says their info is incorrect. They want:\n\n**Set name:** ${name}\n**Email:** ${email}\n**School:** ${school}\n\nPlease manually update their nickname/roles if needed.`,
                color: 0xFF0000
              }]
            })
          });
        }
      } catch (err) {
        console.error('Failed to post user correction', err);
      }
    })());

    return interactionResponse({ content: 'Your correction has been sent to the server staff!', flags: EPHEMERAL_FLAG });
  }

  // Handle announce modal before the canConfigure gate (staff can announce)
  if (body.data && body.data.custom_id === 'modal_announce') {
    if (!(await canUseCommands(body.member, env, guildId))) {
      return interactionResponse({
        content: '❌ You do not have permission to use `/announce`.',
        flags: EPHEMERAL_FLAG
      });
    }

    const announceTitle = getModalInputValue(body, 'input_announce_title').trim();
    const announceBody = getModalInputValue(body, 'input_announce_body').trim();
    const announceFooter = getModalInputValue(body, 'input_announce_footer').trim();
    const channelId = body.channel_id || body.channel && body.channel.id || '';

    if (!announceTitle && !announceBody) {
      return interactionResponse({
        content: '❌ Please provide at least a title or message body.',
        flags: EPHEMERAL_FLAG
      });
    }

    if (!channelId) {
      return interactionResponse({
        content: '❌ Could not determine the channel to post in.',
        flags: EPHEMERAL_FLAG
      });
    }

    const invokerId = getInvokerId(body);
    const embed = {
      title: announceTitle || undefined,
      description: announceBody || undefined,
      color: 0x5865F2,
      footer: announceFooter ? { text: announceFooter } : { text: 'School Status' },
      timestamp: new Date().toISOString()
    };

    const postRes = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ embeds: [embed] })
    });

    if (!postRes.ok) {
      const errText = await postRes.text();
      console.error('Announce post failed:', errText);
      return interactionResponse({
        content: `❌ Failed to post announcement (Discord error ${postRes.status}). Make sure the bot has permission to send messages in this channel.`,
        flags: EPHEMERAL_FLAG
      });
    }

    logAction(`📣 Announcement posted to <#${channelId}>${invokerId ? ` by <@${invokerId}>` : ''}.`, { guildId });

    return interactionResponse({
      content: `✅ Announcement posted to <#${channelId}>!`,
      flags: EPHEMERAL_FLAG
    });
  }

  // Handle announcement-request modal: posts the request to the staff-configured
  // announcement-request channel (open to all users).
  if (body.data && body.data.custom_id === 'modal_requestannouncement') {
    const summary = getModalInputValue(body, 'input_request_summary').trim();
    const link = getModalInputValue(body, 'input_request_link').trim();

    if (!summary) {
      return interactionResponse({
        content: '❌ A summary is required.',
        flags: EPHEMERAL_FLAG
      });
    }

    const stored = await getConfig(env, guildId);
    const channelId = stored.announcement_request_channel_id;

    if (!channelId) {
      return interactionResponse({
        content: '❌ Announcement requests are not set up in this server yet. Ask a moderator to configure the request channel in the control panel.',
        flags: EPHEMERAL_FLAG
      });
    }

    const invokerId = getInvokerId(body);
    const embed = {
      title: '📢 Announcement Request',
      color: 0xF1C40F,
      fields: [
        {
          name: '📋 Summary',
          value: summary,
          inline: false
        },
        ...(link ? [{ name: '🔗 Link to Story', value: `<${link}>`, inline: false }] : []),
        {
          name: '👤 Requested by',
          value: `<@${invokerId || 'unknown user'}>`,
          inline: true
        },
        {
          name: '📊 Status',
          value: 'Pending Review',
          inline: true
        }
      ],
      footer: { text: 'School Status · Announcement Request System' },
      timestamp: new Date().toISOString()
    };

    const postRes = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        embeds: [embed],
        components: [{
          type: 1,
          components: [
            {
              type: 2,
              style: 2,
              label: '✅ Approve',
              custom_id: `annreq_approve_${invokerId}`
            },
            {
              type: 2,
              style: 4,
              label: '❌ Deny',
              custom_id: `annreq_deny_${invokerId}`
            }
          ]
        }]
      })
    });

    if (!postRes.ok) {
      const errText = await postRes.text();
      console.error('Request announcement post failed:', errText);
      return interactionResponse({
        content: `❌ Failed to post announcement request (Discord error ${postRes.status}).`,
        flags: EPHEMERAL_FLAG
      });
    }

    logAction(`📝 Announcement request submitted${invokerId ? ` by <@${invokerId}>` : ''} to <#${channelId}>.`, { guildId });

    return interactionResponse({
      content: '✅ Your announcement request has been submitted to the staff channel!',
      flags: EPHEMERAL_FLAG
    });
  }

  // Handle denial-reason modal: staff denied a request and supplied a reason.
  if (body.data && typeof body.data.custom_id === 'string' && body.data.custom_id.startsWith('modal_annreq_deny_')) {
    // Reviewing requests is a staff action; anyone who could see the request
    // channel used to be able to deny (and DM) on staff's behalf.
    if (!(await canUseCommands(body.member, env, guildId))) {
      return interactionResponse({ content: '❌ Only staff can review announcement requests.', flags: EPHEMERAL_FLAG });
    }
    const targetUserId = body.data.custom_id.replace('modal_annreq_deny_', '');
    const reason = getModalInputValue(body, 'input_deny_reason').trim();

    if (!reason) {
      return interactionResponse({
        content: '❌ A reason is required when denying a request.',
        flags: EPHEMERAL_FLAG
      });
    }

    // Update the original message to show it was denied (remove buttons).
    const originalMessage = body.message;
    const originalEmbed = originalMessage.embeds && originalMessage.embeds[0] ? originalMessage.embeds[0] : {};
    // Update the Status field to Denied
    const updatedFields = (Array.isArray(originalEmbed.fields) ? originalEmbed.fields : []).map(f =>
      f.name === '📊 Status' ? { name: '📊 Status', value: 'Denied ❌', inline: true } : f
    );
    const updatedEmbed = {
      ...originalEmbed,
      color: 0xE74C3C,
      fields: updatedFields,
      footer: {
        ...(originalEmbed.footer || {}),
        text: `Denied — reason: ${reason}`
      }
    };

    try {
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
    } catch { /* best effort */ }

    // DM the requesting user with the denial + reason (synchronous so it completes before we respond).
    try {
      await dmUser(env, targetUserId, `❌ **Your announcement request was not approved.**\n\n**Reason:** ${reason}`);
      logAction(`📝 Announcement request denied by <@${getInvokerId(body)}> for user <@${targetUserId}>: ${reason}`, { guildId });
    } catch (e) {
      console.error('Failed to DM denial reason:', e);
    }

    return interactionResponse({
      content: '❌ Request denied. The requesting user has been DM\'d with the reason.',
      flags: EPHEMERAL_FLAG
    });
  }

  if (body.data && body.data.custom_id === 'modal_music_song') {
    const rawLink = getModalInputValue(body, 'input_music_link').trim();
    const invokerId = getInvokerId(body);
    const channelId = body.channel_id;

    // The link is pasted into a message the bot posts, so it was a way to make
    // the bot ping @everyone or smuggle extra text into the bridge command.
    // Only a single http(s) URL is accepted, and the post never pings.
    let link = '';
    try {
      const u = new URL(rawLink);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !/\s/.test(rawLink)) link = u.toString();
    } catch {}
    if (!link) {
      return interactionResponse({
        content: '❌ Please paste a single song link starting with `https://`.',
        flags: EPHEMERAL_FLAG
      });
    }

    ctx.waitUntil((async () => {
      try {
        const resp = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: `GREET_BOT_COMMAND: PLAY_SONG ${link} ${invokerId}`,
            allowed_mentions: { parse: [] }
          })
        });
        const msg = await resp.json();
        if (msg.id) {
          await new Promise(r => setTimeout(r, 1000));
          await fetch(`https://discord.com/api/v10/channels/${channelId}/messages/${msg.id}`, {
            method: 'DELETE', headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
          }).catch(() => {});
        }
      } catch (e) {
        console.error('Failed to dispatch GREET_BOT_COMMAND: PLAY_SONG', e);
      }
    })());

    return interactionResponse({
      content: `🎶 Added <${link}> to the queue! Our bot will play it shortly.`,
      allowed_mentions: { parse: [] },
      flags: EPHEMERAL_FLAG
    });
  }

  if (body.data && body.data.custom_id === 'modal_dank_apply') {
    const firstName = getModalInputValue(body, 'dank_firstname').trim();
    const lastName = getModalInputValue(body, 'dank_lastname').trim();
    const eSignature = getModalInputValue(body, 'dank_esignature').trim();
    const invokerId = getInvokerId(body);
    const dankChannelId = await env.STATUS_KV.get(`dank_channel:${guildId}`);

    if (!dankChannelId) {
      return interactionResponse({
        content: '❌ Dank Memer applications are not configured on this server. Staff must run `/dankstaffsetup` first.',
        flags: EPHEMERAL_FLAG
      });
    }

    const embed = {
      title: 'New Dank Memer Application',
      color: 0xF1C40F, // yellow
      fields: [
        { name: 'User', value: `<@${invokerId}> (${invokerId})` },
        { name: 'Name', value: `${firstName} ${lastName}` },
        { name: 'E-signature', value: eSignature }
      ],
      timestamp: new Date().toISOString()
    };

    const postRes = await fetch(`https://discord.com/api/v10/channels/${dankChannelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        embeds: [embed],
        components: [{
          type: 1,
          components: [
            { type: 2, style: 3, label: 'Approve', custom_id: `dank_approve:${invokerId}` },
            { type: 2, style: 4, label: 'Disapprove', custom_id: `dank_disapprove:${invokerId}` }
          ]
        }]
      })
    });

    if (!postRes.ok) {
      return interactionResponse({
        content: `❌ Failed to send application to the staff channel. Discord API returned ${postRes.status}.`,
        flags: EPHEMERAL_FLAG
      });
    }

    await env.STATUS_KV.put(`dank_applied:${guildId}:${invokerId}`, 'true');

    return interactionResponse({
      content: '✅ Your application has been submitted to the staff. You will receive a DM when it is reviewed.',
      flags: EPHEMERAL_FLAG
    });
  }

  if (body.data && body.data.custom_id === 'modal_staff_apply') {
    const reason = getModalInputValue(body, 'staff_reason').trim();
    const experience = getModalInputValue(body, 'staff_experience').trim();
    const conflict = getModalInputValue(body, 'staff_conflict').trim();
    const age = getModalInputValue(body, 'staff_age').trim();
    const invokerId = getInvokerId(body);
    const staffAppChannelId = await env.STATUS_KV.get(`staffapp_channel:${guildId}`);

    if (!staffAppChannelId) {
      return interactionResponse({
        content: '❌ Staff applications are not configured on this server. Staff must run `/staffappsetup` first.',
        flags: EPHEMERAL_FLAG
      });
    }

    const embed = {
      title: 'New Staff Application',
      color: 0x3498DB, // blue
      fields: [
        { name: 'User', value: `<@${invokerId}> (${invokerId})` },
        { name: 'Why do you want to join the staff team?', value: reason.substring(0, 1024) },
        { name: 'Do you have any prior experience?', value: experience.substring(0, 1024) },
        { name: 'How do you handle conflict?', value: conflict.substring(0, 1024) },
        { name: 'What is your age?', value: age.substring(0, 1024) }
      ],
      timestamp: new Date().toISOString()
    };

    const postRes = await fetch(`https://discord.com/api/v10/channels/${staffAppChannelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        embeds: [embed],
        components: [{
          type: 1,
          components: [
            { type: 2, style: 3, label: 'Approve', custom_id: `staff_approve:${invokerId}` },
            { type: 2, style: 4, label: 'Disapprove', custom_id: `staff_disapprove:${invokerId}` }
          ]
        }]
      })
    });

    if (!postRes.ok) {
      return interactionResponse({
        content: `❌ Failed to send application to the staff channel. Discord API returned ${postRes.status}.`,
        flags: EPHEMERAL_FLAG
      });
    }

    await env.STATUS_KV.put(`staffapp_applied:${guildId}:${invokerId}`, 'true');

    return interactionResponse({
      content: '✅ Your staff application has been submitted to the team. You will receive a DM when it is reviewed.',
      flags: EPHEMERAL_FLAG
    });
  }

  if (!(await canConfigure(body.member, env, guildId))) {
    return interactionResponse({
      content: 'You do not have permission to configure this bot.',
      flags: EPHEMERAL_FLAG
    });
  }

  const modalId = body.data.custom_id;
  let config = await getConfig(env, guildId);
  let updated = false;

  if (modalId === 'modal_set_color') {
    const val = getModalInputValue(body, 'input_color').trim();
    const editingKey = config.editing_status_key || 'normal_operations';

    if (val.toLowerCase() === 'default' || val.toLowerCase() === 'none' || val.toLowerCase() === 'clear') {
      if (!config.status_embed_colors) config.status_embed_colors = {};
      delete config.status_embed_colors[editingKey];
      updated = true;
    } else {
      const hexMatch = val.match(/^#?([0-9A-Fa-f]{6})$/);
      if (hexMatch) {
        const colorInt = parseInt(hexMatch[1], 16);
        if (!config.status_embed_colors) config.status_embed_colors = {};
        config.status_embed_colors[editingKey] = colorInt;
        updated = true;
      } else {
        return interactionResponse({
          content: `❌ Invalid HEX color \`${val}\`. Use a 6-digit hex code (e.g. \`2ECC71\`).`,
          flags: EPHEMERAL_FLAG
        });
      }
    }
  }

  if (modalId === 'modal_set_playlist') {
    const val = getModalInputValue(body, 'input_playlist').trim();
    if (!val || val.toLowerCase() === 'clear' || val.toLowerCase() === 'none') {
      delete config.music_playlist_url;
      updated = true;
    } else {
      config.music_playlist_url = val;
      updated = true;
    }
    // No need to redirect page, staying on config_music
  }

  if (modalId === 'modal_add_keyword') {
    const channelRaw = getModalInputValue(body, 'input_keyword_channel').trim();
    const termsRaw = getModalInputValue(body, 'input_keyword_terms') || '';
    const responseRaw = getModalInputValue(body, 'input_keyword_response').trim();

    // Accept a raw ID or a <#id> mention / full channel URL, so staff can paste
    // whatever is easiest to copy.
    const channelMatch = channelRaw.match(/(\d{17,20})/);
    if (!channelMatch) {
      return interactionResponse({
        content: '❌ Invalid channel. Paste the channel ID (enable Developer Mode, then right-click the channel → Copy Channel ID).',
        flags: EPHEMERAL_FLAG
      });
    }
    const channelId = channelMatch[1];

    const keywords = termsRaw
      .split(',')
      .map(k => k.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 25);
    if (!keywords.length) {
      return interactionResponse({
        content: '❌ Add at least one keyword or phrase.',
        flags: EPHEMERAL_FLAG
      });
    }

    if (!Array.isArray(config.keyword_rules)) config.keyword_rules = [];
    if (config.keyword_rules.length >= 25) {
      return interactionResponse({
        content: '❌ You already have 25 auto-reply rules (the Discord limit). Remove one first.',
        flags: EPHEMERAL_FLAG
      });
    }
    config.keyword_rules.push({
      channel_id: channelId,
      keywords,
      response: responseRaw.slice(0, 1000)
    });
    updated = true;

    const invokerId = getInvokerId(body);
    logAction(`💬 Auto-reply rule added for <#${channelId}>: ${keywords.join(', ')}${invokerId ? ` by <@${invokerId}>` : ''}.`, { guildId });
    await env.STATUS_KV.put(`panel_page:${guildId}`, 'config_autoreply');
  }

  if (modalId === 'modal_set_footer') {
    const val = getModalInputValue(body, 'input_footer').trim();
    if (val.toLowerCase() === 'default' || val.toLowerCase() === 'none' || val.toLowerCase() === 'clear') {
      delete config.alert_embed_footer;
      updated = true;
    } else {
      config.alert_embed_footer = val.slice(0, 2048);
      updated = true;
    }
  }

  if (modalId === 'modal_add_event') {
    const dateStr = getModalInputValue(body, 'input_event_date').trim();
    const descStr = getModalInputValue(body, 'input_event_desc').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      await putCalendarEvent(env, guildId, dateStr, descStr);
      const invokerId = getInvokerId(body);
      logAction(`📅 Calendar event added: **${dateStr}** - *${descStr}*${invokerId ? ` by <@${invokerId}>` : ''}.`, { guildId });
      updated = true;
    } else {
      return interactionResponse({
        content: '❌ Invalid date format. Please use `YYYY-MM-DD` (e.g. `2026-12-25`).',
        flags: EPHEMERAL_FLAG
      });
    }
  }

  if (modalId === 'modal_remove_event') {
    const dateStr = getModalInputValue(body, 'input_event_date').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      await deleteCalendarEvent(env, guildId, dateStr);
      const invokerId = getInvokerId(body);
      logAction(`📅 Calendar event removed for date: **${dateStr}**${invokerId ? ` by <@${invokerId}>` : ''}.`, { guildId });
      updated = true;
    } else {
      return interactionResponse({
        content: '❌ Invalid date format. Please use `YYYY-MM-DD` (e.g. `2026-12-25`).',
        flags: EPHEMERAL_FLAG
      });
    }
  }

  if (modalId === 'modal_set_override') {
    const daysRaw = getModalInputValue(body, 'input_override_days').trim();
    const titleRaw = getModalInputValue(body, 'input_override_title').trim();
    const detailsRaw = getModalInputValue(body, 'input_override_details').trim();

    const daysParsed = parseInt(daysRaw, 10);
    if (isNaN(daysParsed) || daysParsed < 1 || daysParsed > 30) {
      return interactionResponse({
        content: '❌ Invalid duration. Please specify a number of days between 1 and 30.',
        flags: EPHEMERAL_FLAG
      });
    }

    const overrideStatusKey = config.editing_override_status_key || 'normal_operations';
    const statusLabel = STATUS_LABELS[overrideStatusKey] || 'Override';

    const overrideObj = {
      status_key: overrideStatusKey,
      status_label: statusLabel,
      details: detailsRaw,
      title: titleRaw,
      until: Date.now() + daysParsed * 24 * 60 * 60 * 1000
    };

    await setOverride(env, guildId, overrideObj);

    const invokerId = getInvokerId(body);
    logAction(`🛠️ Status override enabled: **${statusLabel}** for **${daysParsed} days**${invokerId ? ` by <@${invokerId}>` : ''}.`, { guildId });

    // The check this kicks off posts the override and re-renders the panel, so
    // the dashboard's "Active Override" line updates without a log write here.
    ctx.waitUntil(doCheckAndPost(env, { source: 'override-set', invokerId, guildId }));
    ctx.waitUntil(dispatchVoiceAnnouncement(env, guildId, `HCPSS Status Update (${statusLabel})`));

    await env.STATUS_KV.put(`panel_page:${guildId}`, 'config_manual_status');
    delete config.editing_override_status_key;
    updated = true;
  }

  if (updated) {
    await setConfig(env, guildId, config);
  }

  const payload = await buildControlPanelPayload(env, guildId, updated ? config : null);
  return jsonResponse({
    type: 7,
    data: payload
  });
}
