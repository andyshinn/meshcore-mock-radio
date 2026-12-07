/**
 * The CommonCLI password commands, shared by the repeater CLI table (./commands.ts) and the sensor model, which runs
 * the same `CommonCLI::handleCommand` after its own commands (fw: simple_sensor-SensorMesh.cpp:519; fw-1.19: :608):
 * `password <pw>` (fw: helpers-CommonCLI.cpp:267-272; fw-1.19: :269-280), `set guest.password <pw>` (fw: :513-516;
 * fw-1.19: :492-500), `get guest.password` (fw: :709-710; fw-1.19: :720-721) and the fw-1.19 `set ro.password [<pw>]`
 * / `get ro.password` (fw-1.19: :502-511, :722-723).
 *
 * `readOnly` selects the fw-1.19 CommonCLI: the `ro.password` key exists and the passwords must differ. Values are
 * cut to `char[16]` at the byte (`fwStrncpyBytes`).
 */
import { fwStrncpyBytes } from './format.js';

/** The three `NodePrefs` passwords (fw: helpers-CommonCLI.h:31, :39; fw-1.19: :41). Mutated by the setters. */
export interface PasswordPrefs {
  password: string;
  guestPassword: string;
  roPassword: string;
}

/** `sizeof(_prefs->password)` = `guest_password` = `ro_password` (fw: helpers-CommonCLI.h:31, :39; fw-1.19: :41). */
const PASSWORD_BUF = 16;

/** `password <pw>`: the reply, and whether the prefs changed (→ `savePrefs()`). `value` = `command + 9`. */
export function setAdminPassword(
  prefs: PasswordPrefs,
  value: string,
  readOnly: boolean,
): { reply: string; changed: boolean } {
  const pw = fwStrncpyBytes(value, PASSWORD_BUF); // fw: :269; fw-1.19: :271
  // fw-1.19: :272-273 must differ from the guest and (set) read-only passwords
  if (readOnly && (pw === prefs.guestPassword || (prefs.roPassword !== '' && pw === prefs.roPassword))) {
    return { reply: 'Error, must differ from guest and ro passwords', changed: false };
  }
  prefs.password = pw;
  return { reply: `password now: ${prefs.password}`, changed: true }; // fw: :271-272
}

/** `set guest.password <pw>` (`value` = `config + 15`). */
export function setGuestPassword(
  prefs: PasswordPrefs,
  value: string,
  readOnly: boolean,
): { reply: string; changed: boolean } {
  const pw = fwStrncpyBytes(value, PASSWORD_BUF);
  // fw-1.19: :495-497 a non-blank guest password must differ from the admin and ro passwords
  if (readOnly && pw !== '' && (pw === prefs.password || pw === prefs.roPassword)) {
    return { reply: 'Error, must differ from admin and ro passwords', changed: false };
  }
  prefs.guestPassword = pw;
  return { reply: 'OK', changed: true };
}

/** fw-1.19 `set ro.password [<pw>]` (`value` = `config + 12`, '' when there is none: clears it). */
export function setRoPassword(prefs: PasswordPrefs, value: string): { reply: string; changed: boolean } {
  const pw = fwStrncpyBytes(value, PASSWORD_BUF); // fw-1.19: :504
  if (pw !== '' && (pw === prefs.password || pw === prefs.guestPassword)) {
    return { reply: 'Error, must differ from admin and guest passwords', changed: false }; // fw-1.19: :505-506
  }
  prefs.roPassword = pw; // fw-1.19: :508 blank disables read-only logins
  return { reply: 'OK', changed: true };
}

/** fw-1.19: `memcmp(config, "ro.password", 11) == 0 && (config[11] == 0 || config[11] == ' ')` (:502). */
export function isSetRoPassword(command: string): boolean {
  return command === 'set ro.password' || command.startsWith('set ro.password ');
}

/**
 * Run `command` if it is one of the password commands on this CommonCLI (`readOnly` = fw-1.19), else undefined. The
 * matches are CommonCLI's: `password ` and the `set` / `get` keys are prefix tests, and no other CommonCLI branch
 * matches these texts first. `onChange` runs after a successful set (`savePrefs()`).
 */
export function passwordCommand(
  command: string,
  prefs: PasswordPrefs,
  readOnly: boolean,
  onChange: () => void = () => {},
): string | undefined {
  let r: { reply: string; changed: boolean } | undefined;
  if (command.startsWith('password ')) r = setAdminPassword(prefs, command.slice(9), readOnly);
  else if (command.startsWith('set guest.password ')) r = setGuestPassword(prefs, command.slice(19), readOnly);
  else if (readOnly && isSetRoPassword(command)) r = setRoPassword(prefs, command.slice(16));
  else if (command.startsWith('get guest.password')) return `> ${prefs.guestPassword}`;
  else if (readOnly && command.startsWith('get ro.password')) return `> ${prefs.roPassword}`;
  if (!r) return undefined;
  if (r.changed) onChange();
  return r.reply;
}
