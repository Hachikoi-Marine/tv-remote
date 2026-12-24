# TV Remote

A small web page that controls a Samsung TV over Wi-Fi.

> [!WARNING]
> **This is a personal project, made for my own TV only: a Samsung UN40N5200 (Tizen, 2018).**
> It has not been tested on any other model, may not work on yours, and comes with no support or warranty.
> You are free to use, copy and modify it however you like.

## Run it

You need [Node.js](https://nodejs.org) 18 or newer, and the computer must be on the same network as the TV.

**Linux**

```bash
git clone https://github.com/Hachikoi-Marine/tv-remote.git
cd tv-remote
./start.sh
```

**Windows:** download the project and double-click `start.cmd`.

Then open <http://localhost:8090>. On the first button press the TV may ask for permission: choose **Allow**.

## Use it from a phone

1. On the computer running the remote, open <http://localhost:8090> and choose **Set a password for other devices**.
2. On the phone, open the `Phone:` address printed when the remote starts, and sign in.

If the page does not load, allow TCP port 8090 through the computer's firewall. With `ufw`, for a `192.168.x.x` network:

```bash
sudo ufw allow from 192.168.0.0/16 to any port 8090 proto tcp
```

No screen on that computer? Set the password from its terminal:

```bash
read -rsp 'Password: ' P; echo
printf '{"password":"%s"}' "$P" | curl -H 'x-remote: 1' -d @- http://localhost:8090/password
```

(Avoid `"` and `\` in the password when setting it this way.)

## Good to know

- The page uses plain HTTP. Keep it on your home network, do not expose it to the internet, and do not reuse a password.
- `state.json` holds the TV pairing token and the password hash. It is created on each computer and ignored by git. Do not share it.
- The TV's certificate is self-signed, so the connection to it is encrypted but not verified.
- Turning the TV on uses Wake-on-LAN, which some TVs ignore once they are fully asleep.

## License

[MIT](LICENSE)
