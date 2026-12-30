// PowerShell on a PC, as SYSTEM, through the QEMU guest agent. Nothing on the PC listens for this, and it needs no password there.
const BOOT = Buffer.from("$ErrorActionPreference = 'Stop'; $s = [Console]::In.ReadToEnd(); & ([ScriptBlock]::Create($s))", 'utf16le').toString('base64');
/** virsh takes the whole request as one argument, and Linux allows 128 KB for that. */
const MOST = 126_000;

/** What runs in the PC's pod: hands the script to Windows and waits for what it prints. */
export function guestCommand(domain, script) {
  const request = JSON.stringify({ execute: 'guest-exec', arguments: { path: 'powershell.exe', arg: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', BOOT], 'input-data': Buffer.from(script).toString('base64'), 'capture-output': true } });
  if (request.length > MOST) throw new Error(`the script is too large for one call (${request.length} bytes)`);
  if (!/^[a-z0-9_-]+$/.test(domain)) throw new Error('not a machine name');
  // `request` is JSON of base64 and fixed words: it holds no single quote, so quoting it is safe
  return `set -uo pipefail
D='${domain}'
R=$(virsh qemu-agent-command "$D" '${request}' 2>&1) || { echo "$R" | head -1 >&2; exit 1; }
P=$(echo "$R" | grep -o '"pid":[0-9]*' | grep -o '[0-9]*'); [ -n "$P" ] || { echo "Windows did not start it" >&2; exit 1; }
for i in $(seq 1 1100); do
  sleep 0.15
  S=$(virsh qemu-agent-command "$D" "{\\"execute\\":\\"guest-exec-status\\",\\"arguments\\":{\\"pid\\":$P}}" 2>&1)
  if echo "$S" | grep -q '"exited":true'; then echo "$S" | grep -o '"out-data":"[^"]*"' | sed 's/"out-data":"//; s/"$//' | base64 -d; exit 0; fi
done
echo "Windows did not finish in time" >&2; exit 1
`;
}

export async function onPc(kube, vm, pod, script) {
  const wrapped = `$ErrorActionPreference = 'Stop'\ntry { [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false) } catch { }\ntry { ${script} } catch { "ERROR $($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))" }`;
  const text = (await kube.exec(pod, 'compute', ['bash', '-s'], guestCommand(`${kube.namespace}_${vm}`, wrapped))).trim();
  if (!text) throw new Error('the machine gave no answer');
  if (text.startsWith('ERROR ')) throw new Error(text.slice(6, 400));
  return text;
}
