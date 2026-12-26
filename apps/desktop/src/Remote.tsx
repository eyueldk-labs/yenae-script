import { useEffect, useMemo, useState } from "react";
import { Check, Copy, ExternalLink, Plus, Trash2 } from "lucide-react";
import { encode } from "uqr";
import { isTauri, type Api, type Remote } from "./api";
import { fmtAgo } from "./fmt";

/** What the person does on the Tailscale page that opened. */
const TODO = {
  signIn: { text: "Sign in to Tailscale on the page that opened. A free account is enough.", button: "Open the page" },
  approve: { text: "Your Tailscale network needs an admin to approve this computer.", button: "Open the page" },
  https: { text: "Last step: allow secure addresses (HTTPS) for your network on the page that opened.", button: "Open the page" },
};

/** Settings → "Use it on your other devices": the switch, what is left to do, and the devices. */
export function RemoteAccess({ api, onAutostart }: { api: Api; onAutostart: () => void }) {
  const [remote, setRemote] = useState<Remote | null>(null);
  const [invite, setInvite] = useState<{ url: string; until: number; had: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // What happens next happens elsewhere (a Tailscale page, the other device), so keep looking.
  useEffect(() => {
    let gone = false;
    const look = () => api.remote().then((r) => !gone && setRemote(r)).catch(() => {});
    look();
    const t = setInterval(look, 1000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [api]);

  // The code did its job, or ran out.
  useEffect(() => {
    if (!invite || !remote) return;
    if (remote.status.step !== "on" || Date.now() > invite.until || remote.devices.some((d) => !invite.had.includes(d.id))) setInvite(null);
  }, [invite, remote]);

  if (!remote) return null;
  const { on, status, devices } = remote;
  const act = async (what: () => Promise<Remote>) => {
    setErr(null);
    try {
      setRemote(await what());
    } catch (e: any) {
      setErr(e.message);
    }
  };

  return (
    <section className="field remote" aria-labelledby="remote-title">
      <div className="row">
        <span id="remote-title" className="grow remote-title">
          Use it on your other devices
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby="remote-title"
          className="switch"
          onClick={() =>
            act(async () => {
              const next = await api.setRemote(!on);
              // It can only be reached while the app runs, so make sure it opens at sign-in.
              if (!on && isTauri()) {
                const a = await import("@tauri-apps/plugin-autostart");
                if (!(await a.isEnabled())) await a.enable();
                onAutostart();
              }
              return next;
            })
          }
        >
          <span className="switch-knob" aria-hidden />
        </button>
      </div>
      <div className="hint">
        {on ? "Works while this computer is on and awake." : "Open Yenae Script on your phone or another computer, over your own private network (Tailscale). Nothing is open to the internet."}
      </div>

      {on && (
        <div className="remote-now" role="status">
          {status.step === "getting" && <span className="muted">Getting it ready. This is a small download, once…</span>}
          {status.step === "starting" && <span className="muted">Connecting…</span>}
          {status.step === "error" && <span className="hint bad">{status.message}</span>}
          {(status.step === "signIn" || status.step === "approve" || status.step === "https") && (
            <div className="row wrap">
              <span className="grow">{TODO[status.step].text}</span>
              <button type="button" className="primary small-btn" onClick={() => api.openRemotePage().catch((e) => setErr(e.message))}>
                <ExternalLink size={14} aria-hidden /> {TODO[status.step].button}
              </button>
            </div>
          )}
        </div>
      )}
      {err && (
        <div className="hint bad" role="alert">
          {err}
        </div>
      )}

      {on && devices.length > 0 && (
        <ul className="ai-list" aria-label="Your devices">
          {devices.map((d) => (
            <li key={d.id} className="ai-row">
              <div className="ai-head">
                <span className="ai-name">
                  {d.name} <span className="muted small">used {fmtAgo(d.seenAt)}</span>
                </span>
                <button type="button" className="ib" aria-label={`Remove ${d.name}`} title="Remove" onClick={() => act(() => api.removeDevice(d.id))}>
                  <Trash2 size={16} aria-hidden />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {status.step === "on" &&
        (invite ? (
          <Invite url={invite.url} onCancel={() =>
              act(async () => {
                const next = await api.cancelInvite();
                setInvite(null);
                return next;
              })
            } />
        ) : (
          <div className="row wrap remote-actions">
            <button
              type="button"
              className="small-btn tint"
              onClick={() =>
                act(async () => {
                  setInvite({ ...(await api.invite()), had: devices.map((d) => d.id) });
                  return api.remote();
                })
              }
            >
              <Plus size={14} aria-hidden /> Add a device
            </button>
            <span className="grow" />
            <button type="button" className="link small" title="Leaves your Tailscale network and removes every device" onClick={() => act(api.signOutRemote)}>
              Sign out of Tailscale
            </button>
          </div>
        ))}
    </section>
  );
}

function Invite({ url, onCancel }: { url: string; onCancel: () => void }) {
  const [copied, setCopied] = useState(false);
  const qr = useMemo(() => encode(url, { border: 2 }), [url]);
  return (
    <div className="invite">
      <svg className="qr" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label="Code to scan with the other device" shapeRendering="crispEdges">
        <rect width={qr.size} height={qr.size} fill="#fff" />
        <path d={qr.data.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : []))).join("")} fill="#000" />
      </svg>
      <div className="invite-steps">
        <ol>
          <li>On the other device, install the Tailscale app and sign in with the same account.</li>
          <li>Scan this code with its camera, or open the link there.</li>
        </ol>
        <div className="hint">It adds one device and works for 10 minutes. An added device can run and change your scripts, so add only your own.</div>
        <div className="row wrap">
          <button type="button" className="small-btn" onClick={() => navigator.clipboard?.writeText(url).then(() => setCopied(true))}>
            {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
            {copied ? "Copied" : "Copy link"}
          </button>
          <button type="button" className="ghost small-btn" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
