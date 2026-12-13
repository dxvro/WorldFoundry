import { describe, expect, it } from 'vitest';
import { formatJoinAddress, lanHost, resolveJoinHost } from './lan';

describe('join host and address formatting', () => {
  it('extracts host names from URLs and strips brackets around IPv6', () => {
    expect(lanHost('http://192.168.178.20:3000')).toBe('192.168.178.20');
    expect(lanHost('http://[2001:db8::1]:3000')).toBe('2001:db8::1');
    expect(lanHost('https://play.example.com:8443/')).toBe('play.example.com');
  });

  it('builds host:port and brackets IPv6 addresses once', () => {
    expect(formatJoinAddress('play.example.com', 25565)).toBe('play.example.com:25565');
    expect(formatJoinAddress('192.168.178.20', 25565)).toBe('192.168.178.20:25565');
    expect(formatJoinAddress('2001:db8::1', 25565)).toBe('[2001:db8::1]:25565');
    expect(formatJoinAddress('[2001:db8::1]', 25565)).toBe('[2001:db8::1]:25565');
    expect(formatJoinAddress('::1', 16261)).toBe('[::1]:16261');
  });

  it('prefers joinHost over lanUrls and falls back to the browser hostname', () => {
    expect(resolveJoinHost({ status: 'ok', database: 'ok', joinHost: 'play.example.com', lanUrls: ['http://192.168.1.5:3000'] }, 'localhost')).toBe('play.example.com');
    expect(resolveJoinHost({ status: 'ok', database: 'ok', joinHost: '2001:db8::1', lanUrls: ['http://192.168.1.5:3000'] }, 'localhost')).toBe('2001:db8::1');
    expect(resolveJoinHost({ status: 'ok', database: 'ok', joinHost: null, lanUrls: ['http://192.168.1.5:3000'] }, 'localhost')).toBe('192.168.1.5');
    expect(resolveJoinHost({ status: 'ok', database: 'ok', lanUrls: ['http://192.168.1.5:3000'] }, 'localhost')).toBe('192.168.1.5');
    expect(resolveJoinHost({ status: 'ok', database: 'ok', joinHost: null, lanUrls: [] }, 'my-pc.local')).toBe('my-pc.local');
    // guest health without publicAddress omits lanUrls and sets joinHost: null -> browser host
    expect(resolveJoinHost({ status: 'ok', database: 'ok', joinHost: null }, 'play.vpn.internal')).toBe('play.vpn.internal');
    expect(resolveJoinHost(null, '[2001:db8::2]')).toBe('2001:db8::2');
    expect(resolveJoinHost(null, '')).toBeNull();
  });
});
