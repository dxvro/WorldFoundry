export const login = {
  documentTitle: 'Sign in · WorldFoundry',
  title: 'Sign-in required',
  passwordIntro:
    'This WorldFoundry is protected by a password. Forgot it? On the server computer, set a new one with the command “worldfoundry reset-password” (Linux) or via “Reset password” in the Start menu (Windows).',
  tokenIntro:
    'This WorldFoundry is protected by an access token. The token is in the configuration (AUTH_TOKEN) on the server computer. It acts as the initial password and can be changed under System after signing in.',
  nameLabel: 'Name (own account only)',
  nameHint: 'Friends with an account of their own enter their name. Leave it empty for the owner password or the guest password.',
  passwordLabel: 'Password',
  tokenLabel: 'Access token',
  retryIn: (seconds: number) => `You can try again in ${seconds} s.`,
  required: 'required',
  submit: 'Sign in',
  codeLabel: 'Code of the authenticator app',
  codeIntro: 'Two-step login is on. Enter the six-digit code your authenticator app shows for WorldFoundry.',
  codeLost: 'Lost the phone? Resetting the password on the server computer (see above) also switches two-step login off.',
  guestHint: 'Guests without an account of their own sign in with the guest password they were given, without a name.',
};
