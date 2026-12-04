import { describe, expect, it } from 'vitest';
import { channelFor, pushCopy } from '../../src/services/push.js';

describe('pushCopy', () => {
  it('writes plain copy without quoting lines', () => {
    expect(pushCopy('game_turn', 'Ada', 'Tides')).toEqual({ title: 'Your turn in Tides', body: 'Ada added a sentence.' });
    expect(pushCopy('game_invite', 'Ada', 'Tides').title).toBe('Ada started a story with you');
    expect(pushCopy('game_finished', null, 'Tides').title).toBe('Tides is finished');
    expect(pushCopy('follow', 'Ada', null).title).toBe('Ada followed you');
    expect(pushCopy('follow_request', null, null).title).toBe('Someone asked to follow you');
    expect(pushCopy('follow_approved', 'Ada', null).title).toBe('Ada accepted your request');
  });
  it('maps kinds to channels', () => {
    expect(channelFor('game_turn')).toBe('games');
    expect(channelFor('follow')).toBe('social');
  });
});
