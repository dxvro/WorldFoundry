import type { TailscaleRunner } from '../src/network/tailscale.js';

// Stands in for the `tailscale` program: keeps the forwarding settings the way its service does and answers like its
// command line (status --json, funnel status --json, funnel --bg --https=N target, funnel --https=N off).
export class FakeTailscale {
  installed = true;
  daemon = true;
  backendState = 'Running';
  version = '1.106.5-tabc-gdef';
  dnsName = 'foundry.tail1234.ts.net.';
  ips = ['100.101.102.103', 'fd7a:115c:a1e0::1'];
  // whether the account of WorldFoundry may change settings (tailscale set --operator)
  operator = true;
  // whether the owner allowed Funnel on the web page
  approved = true;
  serve: {
    TCP?: Record<string, unknown>;
    Web?: Record<string, { Handlers: Record<string, { Proxy?: string; Path?: string }> }>;
    AllowFunnel?: Record<string, boolean>;
    Foreground?: Record<string, { TCP?: Record<string, unknown> }>;
  } | null = null;
  readonly calls: string[] = [];

  get changes(): string[] {
    return this.calls.filter((call) => call.startsWith('funnel ') && !call.startsWith('funnel status'));
  }

  // a forwarding the owner made without WorldFoundry
  occupy(port: number, proxy = 'http://127.0.0.1:9999', funnel = false): void {
    const key = `${this.dnsName.replace(/\.$/, '')}:${port}`;
    this.serve ??= {};
    (this.serve.TCP ??= {})[String(port)] = { HTTPS: true };
    (this.serve.Web ??= {})[key] = { Handlers: { '/': { Proxy: proxy } } };
    if (funnel) (this.serve.AllowFunnel ??= {})[key] = true;
  }

  release(port: number): void {
    const key = `${this.dnsName.replace(/\.$/, '')}:${port}`;
    delete this.serve?.TCP?.[String(port)];
    delete this.serve?.Web?.[key];
    delete this.serve?.AllowFunnel?.[key];
  }

  readonly run: TailscaleRunner = async (args) => {
    this.calls.push(args.join(' '));
    const ok = (stdout = ''): { code: number; stdout: string; stderr: string; missing: boolean } => ({ code: 0, stdout, stderr: '', missing: false });
    const failed = (stderr: string): { code: number; stdout: string; stderr: string; missing: boolean } => ({ code: 1, stdout: '', stderr, missing: false });
    if (!this.installed) return { code: null, stdout: '', stderr: 'spawn tailscale ENOENT', missing: true };
    if (!this.daemon) return failed("failed to connect to local tailscaled; it doesn't appear to be running\n");
    if (args[0] === 'status') {
      return ok(JSON.stringify({ Version: this.version, BackendState: this.backendState, TailscaleIPs: this.backendState === 'Running' ? this.ips : null, Self: { DNSName: this.backendState === 'NeedsLogin' ? '' : this.dnsName } }));
    }
    if (args[0] !== 'funnel') return failed(`unknown subcommand ${args.join(' ')}`);
    if (args[1] === 'status') return ok(JSON.stringify(this.serve));
    const port = Number(/^--https=(\d+)$/.exec(args.find((arg) => arg.startsWith('--https=')) ?? '')?.[1]);
    const off = args.at(-1) === 'off';
    if (!off && !this.approved) {
      return { code: null, stdout: '\nFunnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=abc123\n\n', stderr: '', missing: false };
    }
    if (!this.operator) return failed("sending serve config: Access denied: serve config denied\n\nUse 'sudo tailscale funnel'.\nTo not require root, use 'sudo tailscale set --operator=$USER' once.\n");
    if (off) this.release(port);
    else this.occupy(port, args.at(-1), true);
    return ok('Available on the internet:\n');
  };
}
