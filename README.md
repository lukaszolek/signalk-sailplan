# Sailplan Connect for Signal K (beta)

This plugin sends your boat's position and instrument readings from a Signal K server to your
[Sailplan](https://sailplan.net) account, so the logbook on your phone can use the boat's GPS and
instruments instead of the phone's.

![Sailplan showing depth, wind and polar performance from Signal K (sample data)](./assets/screenshot-navigation.png)

**This is a beta.** It has been tested with a simulator and Signal K Server 2.38, and not yet on a
passage. It is not a navigation or safety system.

## What you need

- Signal K Server with Node 18 or newer, on any computer that runs it.
- Internet on the boat at least now and then. Readings wait on the computer until there is a connection.
- A free [Sailplan](https://sailplan.net) account and the
  [Sailplan beta for iPhone and iPad](https://testflight.apple.com/join/sxU5DbYt), which records the
  passage and shows the instruments. More in the
  [setup guide](https://sailplan.net/en/integrations/signalk).

## What it does

- Reads data from your Signal K server. It never writes to it and never controls anything aboard.
- Only makes outgoing connections to Sailplan. Nothing has to be opened on your boat's router.
- Saves readings on the computer while there is no internet, and sends them later.

## What is sent

Only data about your own boat:

- Always: time, position, speed and course over ground.
- With **Send instrument data** on (the default): speed through water, true heading, true and
  apparent wind, depth, water temperature and whether an engine is running.
- The device name you choose, the plugin version and how many readings are waiting.

Not sent: AIS targets or any other vessel, your boat's name, MMSI or call sign, routes, waypoints,
notes, or anything else in Signal K. As with any web service, Sailplan sees the internet address
you connect from.

A reading older than 30 seconds is treated as missing. It is never presented as current, and speed
over ground is never substituted for speed through water.

Readings are kept by Sailplan for 90 days. Removing the device in Sailplan deletes them. Sharing
your live position with others is off unless you turn it on in Sailplan.

## Pairing

1. In Signal K, open the **App Store**, install `signalk-sailplan` (Sailplan Connect) and restart
   the server. Then enable it in Server → Plugin Config.
2. The plugin status shows a code, such as `Enter code ABCD-2345 in Sailplan: Connect → Signal K`.
3. In Sailplan, open **Connect → Signal K** and enter the code. A code is valid for 10 minutes; a
   new one appears automatically. After an hour the plugin stops asking: restart it to try again.

Recording starts only after pairing. To stop sending, disable the plugin, or remove the device in
Sailplan. After removing it, restart the plugin to pair again.

## Settings

| Setting | Default | |
|---|---|---|
| Sailplan server | `https://sailplan.net` | `https` is required, except for a server on your own network. |
| Device name | Signal K | Shown in Sailplan. |
| Recording interval under way | 10 s | Used above 0.5 knots. |
| Recording interval when stopped | 60 s | |
| Send instrument data | on | Off sends position, speed and course only. |

## When you are offline

Readings are written to the plugin's data folder and sent, oldest first, when the connection
returns. They survive a restart or a power cut (a power cut may lose the last minute or two of
recordings). The queue holds up to 30 days or 100 MB; beyond that the oldest readings are dropped and the
plugin status warns you.

When you remove the device in Sailplan, the plugin deletes the readings still waiting on the
computer the next time it connects, so they never reach the account paired after yours. Changing the
server address also deletes them.

## Troubleshooting

| Status or problem | What to do |
|---|---|
| `Offline, N waiting` | Check the boat's internet connection. Nothing is lost. |
| `waiting for a position` | Check that Signal K shows `navigation.position` (Data Browser). |
| `Pair again` | The device was removed in Sailplan. Restart the plugin and enter the new code. |
| `Not paired. Restart the plugin…` | No code was entered within an hour. |
| Nothing is recorded after a reboot without internet | The computer's clock is not set. The plugin needs GPS time in Signal K or a correct system clock. |
| Certificate errors | Check the computer's date and time. |
| No true wind | Sailplan needs water referenced true wind, or apparent wind **and** speed through water. |
| No engine state | Your engine data must appear under `propulsion.*` in Signal K. |

True wind computed by the plugin ignores leeway and heel. Ground referenced wind is not used.

The token that identifies your device is stored in `token.json` in the plugin's data folder,
readable only by the Signal K user. It is never logged.

## Development

Needs Node 18 or newer. There are no dependencies and no build step.

```sh
npm test
```

To try it in a local Signal K server, run `npm link` here, then `npm link signalk-sailplan` in
`~/.signalk`, and restart the server.

The simulator sails from Lavrio to Vourkari (Kea) through the real plugin code, without a Signal K
server. The route and data are invented and not for navigation.

```sh
node dev/simulate.js --server http://localhost:8000 --speed 60
node dev/simulate.js --server http://localhost:8000 --speed 60 --offline-at 20 --offline-for 30
```

It prints a pairing code to enter in Sailplan. `--offline-at` and `--offline-for` are minutes of
passage time; you can also press Enter to lose or restore the connection. The simulator exits when
the boat has arrived and everything is sent. Above speed 1 the timestamps start in the past (so that
they do not run into the future), and the live view in the app may show the boat as out of date
until the passage catches up. `--data-dir` keeps the pairing between runs.

The Sailplan API that the plugin talks to is not public or stable yet.

## Questions and problems

[Open an issue](https://github.com/lukaszolek/signalk-sailplan/issues) or write to
[contact@sailplan.net](mailto:contact@sailplan.net). Please leave out your token and your position.
