import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { DiscordBotUpdate, DiscordBotView, DiscordTestResult } from '../lib/types';
import { FakeSocket } from './fakes';
import { baseRoutes, mockApi, serverFixture, type MockApi } from './mockApi';

const APP_ID = '198622483471925248';
const GUILD_ID = '81384788765712384';
const USER_ID = '100000000000000001';
const TOKEN = 'this-is-not-a-real-token.only-for.the-tests-of-the-bot-Zq9x';

const EMPTY: DiscordBotView = { tokenSet: false, tokenHint: null, applicationId: null, guildId: null, enabled: false, announceStarts: false, people: [], inviteUrl: null, state: { phase: 'off', botName: null, problem: null, retryAt: null } };
const READY: DiscordBotView = { ...EMPTY, tokenSet: true, tokenHint: 'Zq9x', applicationId: APP_ID, guildId: GUILD_ID, inviteUrl: `https://discord.com/oauth2/authorize?client_id=${APP_ID}&scope=bot+applications.commands&permissions=0` };

let api: MockApi;
let view: DiscordBotView;
let testResult: DiscordTestResult;

async function open(initial: DiscordBotView): Promise<HTMLElement> {
  view = initial;
  testResult = { ok: true, botName: 'Helper', problem: null };
  const survival = serverFixture({ id: 'srv-1', name: 'Survival' });
  api = mockApi({
    ...baseRoutes(survival),
    'GET /api/servers': () => ({ body: { servers: [survival, serverFixture({ id: 'srv-2', name: 'Creative' })] } }),
    'GET /api/system/discord': () => ({ body: { discord: view } }),
    'PATCH /api/system/discord': (call) => {
      const { token, ...rest } = call.body as DiscordBotUpdate;
      view = { ...view, ...rest, ...(token === undefined ? {} : { tokenSet: true, tokenHint: token.slice(-4) }) };
      if (view.applicationId !== null) view = { ...view, inviteUrl: READY.inviteUrl };
      return { body: { discord: view } };
    },
    'DELETE /api/system/discord': () => {
      view = EMPTY;
      return { body: { discord: view } };
    },
    'POST /api/system/discord/test': () => ({ body: { result: testResult } }),
  });
  window.history.replaceState(null, '', '/system/integrations');
  render(<App />);
  await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
  act(() => FakeSocket.last.open());
  const heading = await screen.findByRole('heading', { name: 'Discord bot' });
  const section = heading.closest('section') as HTMLElement;
  await within(section).findByLabelText('Application ID');
  return section;
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DiscordSection', () => {
  it('leads through the set-up: values, invite link, people, switch', async () => {
    const user = userEvent.setup();
    const section = within(await open(EMPTY));
    expect(section.getByText('Off')).toBeInTheDocument();
    expect(section.getByRole('switch', { name: 'Bot switched on' })).toBeDisabled();
    expect(section.queryByRole('link', { name: 'Invite the bot' })).toBeNull();
    const save = section.getByRole('button', { name: 'Save' });
    await user.type(section.getByLabelText('Application ID'), '123');
    expect(section.getByRole('alert')).toHaveTextContent('This is not a Discord ID');
    expect(save).toBeDisabled();
    await user.clear(section.getByLabelText('Application ID'));
    await user.type(section.getByLabelText('Application ID'), ` ${APP_ID}`);
    await user.type(section.getByLabelText('ID of the Discord server'), GUILD_ID);
    const token = section.getByLabelText('Token of the bot');
    expect(token).toHaveAttribute('type', 'password');
    await user.type(token, TOKEN);
    await user.click(save);
    await section.findByText('Saved.');
    expect(api.callsTo('PATCH /api/system/discord').map((call) => call.body)).toEqual([{ applicationId: APP_ID, guildId: GUILD_ID, token: TOKEN }]);
    // the token leaves the page with the request
    expect(section.getByLabelText('New token of the bot')).toHaveValue('');
    expect(section.getByText(/ends with Zq9x/)).toBeInTheDocument();
    // the steps stay open: the link is the next one
    const steps = section.getByText('How to set it up').closest('details') as HTMLDetailsElement;
    expect(steps.open).toBe(true);
    expect(section.getByText('Invite the bot').closest('a')).toHaveAttribute('href', READY.inviteUrl);

    await user.click(section.getByRole('button', { name: 'Add person' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add person' }));
    await user.type(dialog.getByLabelText('Name'), 'Anna');
    await user.type(dialog.getByLabelText('Discord user ID'), USER_ID);
    await user.selectOptions(dialog.getByLabelText('May'), 'view');
    await user.click(dialog.getByRole('checkbox', { name: 'Creative' }));
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await section.findByText('Anna');
    expect(api.callsTo('PATCH /api/system/discord').at(-1)?.body).toEqual({ people: [{ userId: USER_ID, name: 'Anna', access: 'view', servers: ['srv-2'] }] });
    expect(section.getByText('only see the servers · Creative')).toBeInTheDocument();

    await user.click(section.getByRole('switch', { name: 'Bot switched on' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/system/discord').at(-1)?.body).toEqual({ enabled: true }));
  });

  it('lets the owner fold the steps, and starts folded when everything is set up', async () => {
    const user = userEvent.setup();
    const section = within(await open({ ...READY, people: [{ userId: USER_ID, name: 'Anna', access: 'manage', servers: ['srv-1'] }] }));
    const summary = section.getByText('How to set it up');
    const steps = summary.closest('details') as HTMLDetailsElement;
    expect(steps.open).toBe(false);
    await user.click(summary);
    expect(steps.open).toBe(true);
    // a change that draws the section again leaves them as they are
    await user.click(section.getByRole('switch', { name: 'Bot switched on' }));
    await waitFor(() => expect(section.getByRole('switch', { name: 'Bot switched on' })).toBeChecked());
    expect(steps.open).toBe(true);
  });

  it('keeps the errors of the dialogs and of the page apart', async () => {
    const user = userEvent.setup();
    const section = within(await open(READY));
    const fail = (message: string) => () => ({ status: 500, body: { error: { code: 'SOMETHING_NEW', message } } });
    api.set('PATCH /api/system/discord', fail('switch failed'));
    await user.click(section.getByRole('switch', { name: 'Bot switched on' }));
    await section.findByText('switch failed');

    await user.click(section.getByRole('button', { name: 'Add person' }));
    let dialog = within(await screen.findByRole('dialog', { name: 'Add person' }));
    expect(dialog.queryByText('switch failed')).toBeNull();
    api.set('PATCH /api/system/discord', fail('person failed'));
    await user.type(dialog.getByLabelText('Name'), 'Anna');
    await user.type(dialog.getByLabelText('Discord user ID'), USER_ID);
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await dialog.findByText('person failed');
    expect(screen.getAllByText('person failed')).toHaveLength(1);
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('person failed')).toBeNull());
    await user.click(section.getByRole('button', { name: 'Add person' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Add person' }));
    expect(dialog.queryByText('person failed')).toBeNull();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));

    api.set('DELETE /api/system/discord', fail('removal failed'));
    await user.click(section.getByRole('button', { name: 'Remove bot' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Remove the Discord bot?' }));
    await user.click(dialog.getByRole('button', { name: 'Remove bot' }));
    await dialog.findByText('removal failed');
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('removal failed')).toBeNull());
  });

  it('can be removed when only the server id is stored', async () => {
    const section = within(await open({ ...EMPTY, guildId: GUILD_ID }));
    expect(section.getByRole('button', { name: 'Remove bot' })).toBeEnabled();
  });

  it('edits and removes people, and refuses the same person twice', async () => {
    const user = userEvent.setup();
    const section = within(await open({ ...READY, people: [{ userId: USER_ID, name: 'Anna', access: 'manage', servers: ['srv-1'] }] }));
    await user.click(section.getByRole('button', { name: 'Add person' }));
    const add = within(await screen.findByRole('dialog', { name: 'Add person' }));
    await user.type(add.getByLabelText('Name'), 'Anna again');
    await user.type(add.getByLabelText('Discord user ID'), USER_ID);
    expect(add.getByRole('alert')).toHaveTextContent('already on the list');
    expect(add.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.click(add.getByRole('button', { name: 'Cancel' }));

    await user.click(section.getByRole('button', { name: 'Edit Anna' }));
    const edit = within(await screen.findByRole('dialog', { name: 'Edit Anna' }));
    expect(edit.getByRole('checkbox', { name: 'Survival' })).toBeChecked();
    await user.selectOptions(edit.getByLabelText('May'), 'start');
    await user.click(edit.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/system/discord').at(-1)?.body).toEqual({ people: [{ userId: USER_ID, name: 'Anna', access: 'start', servers: ['srv-1'] }] }));
    await user.click(await section.findByRole('button', { name: 'Remove Anna' }));
    await section.findByText('Nobody can use the bot yet.');
  });

  it('shows the connection without green, names the problem, tests and removes', async () => {
    const user = userEvent.setup();
    const section = within(await open({ ...READY, enabled: true, state: { phase: 'connected', botName: 'Helper', problem: null, retryAt: null } }));
    const chip = section.getByText('Connected as Helper');
    expect(chip).toHaveClass('chip', { exact: true });
    await user.click(section.getByRole('button', { name: 'Test' }));
    expect(await section.findByText('The connection works. The bot is called Helper.')).toBeInTheDocument();
    testResult = { ok: false, botName: null, problem: 'guild' };
    view = { ...view, state: { phase: 'error', botName: null, problem: 'token', retryAt: null } };
    await user.click(section.getByRole('button', { name: 'Test' }));
    expect(await section.findByText('The test failed')).toBeInTheDocument();
    expect(await section.findByText(/Discord does not accept the token/)).toBeInTheDocument();

    await user.click(section.getByRole('button', { name: 'Remove bot' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Remove the Discord bot?' }));
    await user.click(dialog.getByRole('button', { name: 'Remove bot' }));
    await section.findByText('The bot was removed.');
    expect(api.callsTo('DELETE /api/system/discord')).toHaveLength(1);
    expect(section.getByLabelText('Application ID')).toHaveValue('');
  });
});
