import { describe, expect, it } from 'vitest';

import type { WebSocketBroadcast } from '../../src/shared/mattermost.js';
import type { ChannelMemberRecord, ChannelRecord, StoreState, TeamMemberRecord, TeamRecord, UserRecord } from '../../src/server/domain.js';
import { isAdmin, StatusService, WebSocketHub } from '../../src/server/services.js';
import { createEmptyState, type StateStore } from '../../src/server/store.js';

/** Who received a broadcast before fan-out resolved its audience once per broadcast: this rule, per connection. */
function referenceReceives(state: StoreState, userId: string, broadcast: WebSocketBroadcast): boolean {
  if (broadcast.omit_users?.includes(userId)) return false;
  if (broadcast.user_id !== undefined && broadcast.user_id !== userId) return false;
  if (broadcast.user_ids !== undefined && !broadcast.user_ids.includes(userId)) return false;
  if (broadcast.channel_id !== undefined && broadcast.channel_id.length > 0) return referenceActiveChannelIds(state, userId).has(broadcast.channel_id);
  if (broadcast.team_id !== undefined && broadcast.team_id.length > 0) {
    return state.teamMembers.some((member) => member.teamId === broadcast.team_id && member.userId === userId && member.deleteAt === 0);
  }
  return true;
}

function referenceActiveChannelIds(state: StoreState, userId: string): Set<string> {
  const user = state.users.find((candidate) => candidate.id === userId && candidate.deleteAt === 0);
  if (user === undefined) return new Set();
  const activeTeams = state.teams.filter((team) => team.deleteAt === 0);
  const activeTeamIds = isAdmin(user)
    ? new Set(activeTeams.map((team) => team.id))
    : new Set(
        state.teamMembers
          .filter((member) => member.userId === userId && member.deleteAt === 0)
          .filter((member) => activeTeams.some((team) => team.id === member.teamId))
          .map((member) => member.teamId)
      );
  const activeChannelIds = new Set(
    state.channels
      .filter((channel) => channel.deleteAt === 0)
      .filter((channel) => channel.type === 'D' || channel.type === 'G' || (channel.teamId.length > 0 && activeTeamIds.has(channel.teamId)))
      .map((channel) => channel.id)
  );
  return new Set(state.channelMembers.filter((member) => member.userId === userId && activeChannelIds.has(member.channelId)).map((member) => member.channelId));
}

/** A small deterministic generator, so a failure names a reproducible seed. */
function generator(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let mixed = value;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomState(random: () => number): StoreState {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T;
  const chance = (probability: number): boolean => random() < probability;
  const teamIds = ['team-a', 'team-b', 'team-c'];
  // Includes a repeated user ID and a repeated channel ID, which `find`/`filter` order decides.
  const userIds = ['user-1', 'user-2', 'user-3', 'user-4', 'user-5', 'user-6', 'user-2'];
  const channelIds = ['chan-1', 'chan-2', 'chan-3', 'chan-4', 'chan-5', 'chan-6', 'chan-3'];
  const state = createEmptyState();
  state.teams = teamIds.map((id) => ({ id, deleteAt: chance(0.25) ? 1 : 0 }) as TeamRecord);
  state.users = userIds.map((id) => ({ id, deleteAt: chance(0.2) ? 1 : 0, roles: chance(0.3) ? 'system_user system_admin' : 'system_user' }) as UserRecord);
  state.teamMembers = Array.from({ length: 10 }, () => ({ teamId: pick(teamIds), userId: pick(userIds), deleteAt: chance(0.25) ? 1 : 0 }) as TeamMemberRecord);
  state.channels = channelIds.map((id) => {
    const type = pick(['O', 'P', 'D', 'G'] as const);
    return { id, type, deleteAt: chance(0.2) ? 1 : 0, teamId: type === 'O' || type === 'P' || chance(0.3) ? pick([...teamIds, '']) : '' } as ChannelRecord;
  });
  state.channelMembers = Array.from({ length: 18 }, () => ({ channelId: pick(channelIds), userId: pick(userIds) }) as ChannelMemberRecord);
  return state;
}

describe('WebSocket fan-out', () => {
  it('reaches exactly the users the per-connection rule did, with byte-identical frames', async () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = generator(seed);
      const state = randomState(random);
      const store = { read: (reader: (value: StoreState) => unknown) => reader(state), incrementMetric: () => undefined } as unknown as StateStore;
      const hub = new WebSocketHub(store);
      const sockets = ['user-1', 'user-2', 'user-3', 'user-4', 'user-5', 'user-6', 'user-7', 'user-2'].map((userId) => {
        const frames: string[] = [];
        const connection = hub.attach({ send: (payload) => frames.push(payload) }, userId);
        return { userId, connection, frames, expected: [JSON.stringify({ event: 'hello', data: { server_version: '11.8.0', connection_id: connection.id, sequence_number: 0 }, broadcast: { user_id: userId }, seq: 0 })] };
      });
      const broadcasts: WebSocketBroadcast[] = [
        ...['chan-1', 'chan-2', 'chan-3', 'chan-4', 'chan-5', 'chan-6', 'chan-missing'].map((channel_id) => ({ channel_id })),
        ...['team-a', 'team-b', 'team-c', 'team-missing'].map((team_id) => ({ team_id })),
        { channel_id: 'chan-1', omit_users: ['user-1'] },
        { channel_id: 'chan-2', user_ids: ['user-2', 'user-3'] },
        { team_id: 'team-a', user_id: 'user-4' },
        { channel_id: '', team_id: 'team-b' },
        { user_ids: ['user-5'] },
        {}
      ];
      for (const [index, broadcast] of broadcasts.entries()) {
        const data = { channel_id: broadcast.channel_id ?? '', post: JSON.stringify({ id: `post-${index}`, message: 'café "quoted"  ' }), nested: { list: [1, null, true] } };
        await hub.broadcast('posted', data, broadcast);
        for (const socket of sockets) {
          if (referenceReceives(state, socket.userId, broadcast)) {
            socket.expected.push(JSON.stringify({ event: 'posted', data, broadcast, seq: socket.expected.length }));
          }
        }
      }
      for (const socket of sockets) expect(socket.frames, `seed ${seed}, ${socket.userId}`).toEqual(socket.expected);
    }
  });

  it('serialises sequence numbers from a resumed connection as JSON does', async () => {
    const state = createEmptyState();
    const store = { read: (reader: (value: StoreState) => unknown) => reader(state), incrementMetric: () => undefined } as unknown as StateStore;
    const hub = new WebSocketHub(store);
    const frames: string[] = [];
    hub.attach({ send: (payload) => frames.push(payload) }, 'user-1', { connectionId: 'a'.repeat(26), eventSeq: Number.MAX_SAFE_INTEGER - 1 });
    await hub.broadcast('typing', { user_id: 'user-2' }, { user_id: 'user-1' });
    await hub.broadcast('typing', { user_id: 'user-2' }, { user_id: 'user-1' });
    // The hello frame takes the resumed number; the events continue from it, past the safe range.
    expect(frames.slice(1)).toEqual([
      JSON.stringify({ event: 'typing', data: { user_id: 'user-2' }, broadcast: { user_id: 'user-1' }, seq: Number.MAX_SAFE_INTEGER }),
      JSON.stringify({ event: 'typing', data: { user_id: 'user-2' }, broadcast: { user_id: 'user-1' }, seq: Number.MAX_SAFE_INTEGER + 1 })
    ]);
  });

  it('reports statuses by ID in order, the first stored one per user, offline otherwise', () => {
    const state = createEmptyState();
    state.statuses = [
      { user_id: 'user-1', status: 'online', manual: false, last_activity_at: 5 },
      { user_id: 'user-2', status: 'dnd', manual: true, last_activity_at: 6 },
      { user_id: 'user-1', status: 'away', manual: true, last_activity_at: 7 }
    ];
    const store = { read: (reader: (value: StoreState) => unknown) => reader(state), incrementMetric: () => undefined } as unknown as StateStore;
    const statuses = new StatusService(store, new WebSocketHub(store));
    const ids = ['user-3', 'user-1', 'user-2', 'user-1'];
    expect(statuses.byIds(ids)).toEqual(ids.map((id) => statuses.get(id)));
    expect(statuses.byIds(ids).map((status) => status.status)).toEqual(['offline', 'online', 'dnd', 'online']);
    expect(statuses.byIds([])).toEqual([]);
  });
});
