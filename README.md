# Mishmash

A networked VJ rig. One computer hosts the show; everyone else on the same network
opens a link and sends pictures to it — a screen or window, a camera, image files,
a sketch pad, or sound. The VJ picks what goes on the big screen, and every change
lands on the beat.

"Mishmash" is a working title. Rename freely.

## Start it

You need [Node.js](https://nodejs.org) 18 or newer. There is nothing to install.

    node server.js

(or double-click **Start Mishmash.command** on a Mac / **Start Mishmash.bat** on Windows).

The console opens at **http://localhost:4747**. The terminal prints the link, join
code and a QR code for artists; the same invite is on the console's first screen and
behind the **Invite** button.

Use Chrome or Edge on the host computer. Guests can use any current browser,
including phones.

To try it alone, open **http://localhost:4747/guest** in a second window on the same
computer and send yourself a sketch.

## How a show runs

1. **Artists join.** They open the link on the same Wi-Fi and choose what to send.
   The first visit shows a "not private" warning, because the security certificate is
   made on your computer rather than bought: *Advanced → Proceed*. (Browsers refuse to
   share a screen or camera without HTTPS, which is why the certificate exists.)
2. **Their feeds appear under Sources.** Click one and it takes the stage at the next
   bar, using the transition you've chosen. **Layer** blends a second source on top.
3. **Music comes in** from "Music from" at the bottom right: a mic or line in on this
   computer, a browser tab, an audio file, or any guest who is sending **Sound** (a DJ's
   laptop with the mixer plugged into its line in works well). The waveform scrolls
   along the bottom and the console finds the tempo by itself.
4. **You play.** Effects, hits and source changes all wait for the next beat, so
   nothing lands off-time.

Artists see a tally on their own page: *In the wings*, *Up next*, *On screen now*.

## The console

| Area | What it does |
| --- | --- |
| **Sources** (left) | Everything you can put on stage. Number keys `1`–`9` cue the first nine. Drop picture or video files here to add your own. |
| **Stage** (middle) | What the audience sees. **Projector window** opens a clean copy to drag onto the projector; double-click it for fullscreen. |
| **Change with / over** | The transition between sources, and how many beats it takes. |
| **Hits** (orange pads) | Full-field moments — Flash, Blackout, Spin, Freeze, Tunnel… Keys `Q`–`P`, `[`, `]`. |
| **Pulse** | How hard the picture pumps with the music. This is on by default. |
| **Effects** (right) | 21 effects in four groups: Distort, Color, Pattern, Tessellate. The button turns one on at the next beat; knobs act instantly; **React** lets the music push the main knob. |
| **Tempo** (bottom left) | **Follow** tracks the music. **Tap** (`Space`) sets it by hand. **÷2 / ×2** for half and double time. **This is 1** marks the start of a bar. |
| **Timeline** (bottom) | Past audio on the left of the white line, coming beats on the right, with queued cues pinned to them. |
| **Sync** knob | Slides the visuals earlier or later if they feel ahead of or behind the room. |

### Queueing

Normally a tap fires on the very next beat (sources: next beat or bar, your choice).
Turn on **Queue taps**, or hold `Shift` while you tap, and cues line up one after
another instead — one per beat or bar. Build a sequence, then watch it play out on the
timeline. `Esc` clears the queue.

### Knobs

Drag up or down, scroll, or use arrow keys. Hold `Shift` for fine control.
Double-click to reset.

## When the network misbehaves

- **Guests can't reach the link.** They must be on the same network as the host, and
  the host's firewall must allow Node to accept connections (macOS and Windows ask the
  first time — say yes). Guest Wi-Fi networks that isolate devices from each other
  won't work; a small travel router you bring yourself is the dependable option.
  No internet connection is needed.
- **"Connected the slow way."** Live video normally travels straight from the guest to
  the host (WebRTC). If that can't connect, the guest page falls back to sending about
  ten snapshots a second through the server. It still works; it's just choppier, and
  sound can't travel this way.
- **A guest drops out.** Their page reconnects by itself. If their feed was on stage,
  the last frame holds until you pick something else.
- **You reload the console.** Guests reattach on their own within a couple of seconds.
- **The picture freezes.** Browsers pause pages that are hidden. Keep the console
  window visible on your screen (not minimised or on another desktop) during the show.

## Settings

    HOST_PORT=5000 GUEST_PORT=5001 node server.js    # different ports
    CODE=DISCO node server.js                         # choose the join code
    node server.js --new-code                         # make a fresh join code
    node server.js --no-open                          # don't open the browser

The join code and certificate are kept in `.mishmash/` so the invite stays the same
between runs. Delete that folder to start fresh.

**Flash guard** (top bar, on by default) softens Flash and slows Strobe. Leave it on
unless you know the room.

## How it's put together

    server.js            the whole backend: serves pages, passes messages, relays stills
    lib/cert.js          makes the self-signed HTTPS certificate
    lib/qr.js            makes the QR code
    public/
      host.html          the console
      host/main.js       wiring + the cue system (everything lands on a beat)
      host/engine.js     WebGL: mixes sources and draws the stage
      host/shaders.js    the GLSL for transitions, effects and hits
      host/fx.js         the effects rack, described as data — add an effect here
      host/audio.js      inputs, waveform, loudness; drives the beat clock
      host/beat.js       tempo + beat tracking (no browser APIs; easy to test)
      host/worklet.js    audio-thread analysis
      host/net.js        guests, WebRTC handshakes
      host/sources.js    source types + the built-in animations
      host/timeline.js   the strip along the bottom
      host/knob.js       the knob control
      guest.html         the join page
      guest/guest.js     everything an artist can send
      output.html        the projector window
      shared/base.css    colors, type, the "sticker" button

Messages between host and guests go through the server as plain HTTP (a long-lived
event stream down, small POSTs up). Live video and audio go peer-to-peer over WebRTC
with no outside servers. Only the host computer can open the console; guests need the
join code.

To add an effect: add an entry to `FX` in `fx.js` (name, group, up to three knobs),
then read it in `shaders.js` as `uFx[FX_YOURID]` — `x` is how far on it is (0–1) and
`y`, `z`, `w` are the knobs.

## Not built yet

- MIDI controllers (knob and pad mapping)
- Recording the output
- More than one layer, and per-source cropping
- Finding the first beat of the bar automatically (for now, press **This is 1**)
- Removing a guest from the console
