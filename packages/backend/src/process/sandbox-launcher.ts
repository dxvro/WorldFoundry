// The launcher that puts a game server into a Landlock sandbox and then becomes it: exec() keeps the process id, so
// signals, exit codes, the cgroup limits and the metrics work as without it. It is passed to Perl with -e (perl-base
// is part of every Debian and Ubuntu), because a separate file would be one more thing a package could miss.
//
//   perl -e <this> -- [--rw PATH | --ro PATH | --env NAME=VALUE]... -- COMMAND ARGS...
//   perl -e <this> -- --probe        applies an empty sandbox to itself and prints the version of Landlock
//
// Variables of the game travel as --env and are set right before exec(): LD_PRELOAD and LD_LIBRARY_PATH name files in
// the server folder, and the dynamic linker would load them into Perl itself, before the sandbox exists.
// A path that does not exist or cannot be reached is skipped; any other problem ends the start. The network is not
// restricted. From Landlock 6 on, the server can also neither send signals to processes outside nor reach their
// abstract sockets. Exit code 126 means the sandbox could not be set up.
export const SANDBOX_LAUNCHER = String.raw`
use strict; use warnings; use POSIX (); use Errno ();
use constant { CREATE => 444, ADD => 445, RESTRICT => 446, NO_NEW_PRIVS => 38, O_PATH => 0x200000, O_CLOEXEC => 0x80000 };
sub fail { print STDERR "WorldFoundry sandbox: $_[0]\n"; POSIX::_exit(126) }
my (@rules, %env, $probe);
while (@ARGV) {
  my $option = shift @ARGV;
  last if $option eq '--';
  if ($option eq '--probe') { $probe = 1; next }
  my $value = shift @ARGV;
  fail("no value for $option") unless defined $value;
  if ($option eq '--env') { my ($name, $text) = split /=/, $value, 2; $env{$name} = $text; next }
  fail("unknown option $option") unless $option eq '--rw' || $option eq '--ro';
  push @rules, [$option, $value];
}
my $prctl = { x86_64 => 157, aarch64 => 167 }->{ (POSIX::uname())[4] } or fail('unknown processor');
my $abi = syscall(CREATE, 0, 0, 1);
fail("Landlock is not available: $!") if $abi < 1;
# execute, write, read, list, remove and create of every kind; then per version: move between folders (2),
# truncate (3), device control (5)
my $all = (1 << 13) - 1;
$all |= 1 << 13 if $abi >= 2; $all |= 1 << 14 if $abi >= 3; $all |= 1 << 15 if $abi >= 5;
my $attributes = $abi >= 6 ? pack('QQQ', $all, 0, 3) : $abi >= 4 ? pack('QQ', $all, 0) : pack('Q', $all);
my $ruleset = syscall(CREATE, $attributes, length($attributes), 0);
fail("ruleset: $!") if $ruleset < 0;
my $read = 1 | 4 | 8;
# what makes sense for a single file: execute, write, read, truncate, device control
my $file = 1 | 2 | 4 | (1 << 14) | (1 << 15);
for my $rule (@rules) {
  my ($mode, $path) = @$rule;
  my $handle;
  if (!sysopen($handle, $path, O_PATH | O_CLOEXEC)) {
    next if $!{ENOENT} || $!{EACCES} || $!{ENOTDIR};
    fail("$path: $!");
  }
  my $access = $mode eq '--rw' ? $all : $read;
  $access &= $file unless -d $handle;
  my $packed = pack('Ql', $access & $all, fileno($handle));
  syscall(ADD, $ruleset, 1, $packed, 0) == 0 or fail("$path: $!");
  close($handle);
}
syscall($prctl, NO_NEW_PRIVS, 1, 0, 0, 0) == 0 or fail("no_new_privs: $!");
syscall(RESTRICT, $ruleset, 0) == 0 or fail("restrict: $!");
POSIX::close($ruleset);
if ($probe) { print "$abi\n"; exit 0 }
fail('no command') unless @ARGV;
$ENV{$_} = $env{$_} for keys %env;
{ no warnings 'exec'; exec { $ARGV[0] } @ARGV; }
fail("$ARGV[0]: $!");
`;
