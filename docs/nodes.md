# Nodes: other MODC computers joined to this one

A node is another computer running the full My Own Data Center, joined to this one, the **main**. It's the first step to high availability: later, if the main goes down, a node can take over.

## Join a computer as a node

1. Install My Own Data Center on the new computer as usual.
2. On the **main**, open **Settings › Nodes › Add a node**. It shows a code like `K7QM-3XPA`. The code works once, for 10 minutes.
3. On the **new computer**, setup asks *"Found … on your network. Make this computer one of its nodes?"* Pick the main, type the code, and choose **Join as a node**.
   If it doesn't ask (for example, no other MODC was found), open **Settings › Nodes › Make this computer a node**, then type the main's address (like `192.168.1.20`) and the code.

The new computer then says *A node of …* (on the phone's home screen, and in the desktop's top bar), with a link to the main's dashboard.

Setup asks once. If it finds no other MODC, this computer is taken as the first one and isn't asked again. The next computer you install is the one that asks.

## What it does today (stage 1)

- Each node checks in with its main every 15 seconds, so **Settings › Nodes** on the main shows which nodes are online.
- **Remove** on the main, or **Leave** on the node, ends it. Nothing on either computer is deleted.
- Nothing takes over by itself yet, and nothing is copied between them yet. Mirroring the main's settings and a **Make this the main** button come next.

## How joining is kept safe

- The code never crosses the network. Each computer proves to the other that it knows the code, tied to the certificate the new computer actually sees. A computer in the middle can't learn the code, and it can't pass as the main.
- After joining, the node talks to the main only through the main's own certificate authority. The main keeps only a hash of the node's key.
- Requests that arrive through MODC Connect's remote access are refused. Other routes to the server's web port, such as Tailscale or a port forward you set up, can still reach it; the code, the pinned certificate and the node's key are what protect it.
- Wrong codes are limited: after 10 in a minute it waits, and after 20 the open code stops working.
- Computers find each other two ways together: avahi (`_modc._tcp`), and asking each address on the new computer's home network for `/cluster/hello` on the MODC port. The second needs nothing the installer doesn't already open, so it works even when the firewall drops mDNS (Omarchy's does by default). If neither finds it, type the main's address.
