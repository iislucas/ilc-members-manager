import { describe, it, expect } from 'vitest';
import {
  formatEarlierMessagesToggleLabel,
  splitTimelineByLastExchanges,
  TimelineSpeakerSide,
} from './support-message-utils';

interface MockItem {
  id: string;
  side: TimelineSpeakerSide | null;
}

describe('splitTimelineByLastExchanges', () => {
  const getSide = (item: MockItem) => item.side;

  it('shows everything when empty or within 1 speaker run (even with back-to-back messages)', () => {
    expect(splitTimelineByLastExchanges([], getSide)).toEqual({
      hiddenItems: [],
      visibleItems: [],
      hiddenMessageCount: 0,
    });

    const singleSpeaker: MockItem[] = [
      { id: 'm1', side: 'requester' },
      { id: 'm2', side: 'requester' },
      { id: 'm3', side: 'requester' },
    ];
    const res = splitTimelineByLastExchanges(singleSpeaker, getSide);
    expect(res.hiddenItems).toEqual([]);
    expect(res.visibleItems.map((i) => i.id)).toEqual(['m1', 'm2', 'm3']);
    expect(res.hiddenMessageCount).toBe(0);
  });

  it('shows everything when there is only 1 alternation (2 speaker runs), including back-to-back bursts', () => {
    const twoRuns: MockItem[] = [
      { id: 'm1', side: 'requester' },
      { id: 'm2', side: 'requester' },
      { id: 'a1', side: 'admin' },
      { id: 'a2', side: 'admin' },
    ];
    const res = splitTimelineByLastExchanges(twoRuns, getSide);
    expect(res.hiddenItems).toEqual([]);
    expect(res.visibleItems.map((i) => i.id)).toEqual(['m1', 'm2', 'a1', 'a2']);
    expect(res.hiddenMessageCount).toBe(0);
  });

  it('collapses earlier exchanges beyond the last two speaker runs (admin then requester)', () => {
    const items: MockItem[] = [
      { id: 'm1', side: 'requester' },
      { id: 'a1', side: 'admin' },
      { id: 'm2', side: 'requester' },
      { id: 'm3', side: 'requester' },
    ];
    const res = splitTimelineByLastExchanges(items, getSide);
    expect(res.hiddenItems.map((i) => i.id)).toEqual(['m1']);
    expect(res.visibleItems.map((i) => i.id)).toEqual(['a1', 'm2', 'm3']);
    expect(res.hiddenMessageCount).toBe(1);
  });

  it('collapses earlier exchanges while keeping consecutive same-speaker bursts together (requester then admin)', () => {
    const items: MockItem[] = [
      { id: 'm1', side: 'requester' },
      { id: 'a1', side: 'admin' },
      { id: 'm2', side: 'requester' },
      { id: 'm3', side: 'requester' },
      { id: 'a2', side: 'admin' },
      { id: 'a3', side: 'admin' },
    ];
    const res = splitTimelineByLastExchanges(items, getSide);
    expect(res.hiddenItems.map((i) => i.id)).toEqual(['m1', 'a1']);
    expect(res.visibleItems.map((i) => i.id)).toEqual(['m2', 'm3', 'a2', 'a3']);
    expect(res.hiddenMessageCount).toBe(2);
  });

  it('keeps internal notes inside/after the last two exchanges visible and collapses earlier notes without counting them as messages', () => {
    const items: MockItem[] = [
      { id: 'm1', side: 'requester' },
      { id: 'note1', side: null },
      { id: 'a1', side: 'admin' },
      { id: 'status1', side: null },
      { id: 'm2', side: 'requester' },
      { id: 'note2', side: null },
      { id: 'a2', side: 'admin' },
      { id: 'note3', side: null },
    ];
    const res = splitTimelineByLastExchanges(items, getSide);
    expect(res.hiddenItems.map((i) => i.id)).toEqual(['m1', 'note1', 'a1', 'status1']);
    expect(res.visibleItems.map((i) => i.id)).toEqual(['m2', 'note2', 'a2', 'note3']);
    expect(res.hiddenMessageCount).toBe(2);
  });

  it('does not collapse leading notes when there are at most 2 message exchanges', () => {
    const items: MockItem[] = [
      { id: 'note0', side: null },
      { id: 'm1', side: 'requester' },
      { id: 'a1', side: 'admin' },
    ];
    const res = splitTimelineByLastExchanges(items, getSide);
    expect(res.hiddenItems).toEqual([]);
    expect(res.visibleItems.map((i) => i.id)).toEqual(['note0', 'm1', 'a1']);
    expect(res.hiddenMessageCount).toBe(0);
  });
});

describe('formatEarlierMessagesToggleLabel', () => {
  it('formats singular and plural Show/Hide labels with optional internal note counts', () => {
    expect(formatEarlierMessagesToggleLabel(false, 1)).toBe('Show 1 previous message');
    expect(formatEarlierMessagesToggleLabel(true, 1)).toBe('Hide 1 previous message');
    expect(formatEarlierMessagesToggleLabel(false, 4)).toBe('Show 4 previous messages');
    expect(formatEarlierMessagesToggleLabel(true, 4)).toBe('Hide 4 previous messages');
    expect(formatEarlierMessagesToggleLabel(false, 3, 1)).toBe('Show 3 previous messages (1 note)');
    expect(formatEarlierMessagesToggleLabel(true, 3, 2)).toBe('Hide 3 previous messages (2 notes)');
  });
});
