const tool = (name, rpc, description, properties = {}, ownerOnly = false) => ({
	name,
	rpc,
	description,
	parameters: {type: 'object', properties},
	ownerOnly,
})

const mutation = (name, rpc, description, properties = {}, ownerOnly = false, required = []) => {
	const spec = {...tool(name, rpc, description, properties, ownerOnly), kind: 'mutation'}
	if (required.length) spec.parameters = {...spec.parameters, required}
	return spec
}

export const READ_TOOLS = [
	tool('system_diskUsage', 'system.diskUsage', 'Disk used and free on this server, including each app, each virtual machine, and other mounted drives'),
	tool('system_cpuUsage', 'system.cpuUsage', 'CPU used on this server, including each app and each virtual machine'),
	tool('system_memoryUsage', 'system.memoryUsage', 'Memory used on this server, including each app and each virtual machine'),
	tool('system_gpuUsage', 'system.gpuUsage', 'GPU used on this server, including watts when the card reports them'),
	tool('system_cpuTemperature', 'system.cpuTemperature', 'CPU temperature on this server'),
	tool('system_batteryUsage', 'system.batteryUsage', 'Batteries on this server: charge, whether each one is charging, and watts'),
	tool('system_cpuPower', 'system.cpuPower', 'Processor package watts on this server. Null until two readings exist'),
	tool('system_networkUsage', 'system.networkUsage', 'Live network rate on this server, in bytes per second. rx is received and tx is sent. home_linkSpeeds is the saved capacity in megabits'),
	tool('system_history', 'system.history', 'CPU, memory, disk, GPU percent, network bytes per second, and watts for this server over the last hour, the last day, or the last week', {
		range: {type: 'string', enum: ['1h', '24h', '7d'], description: 'Time window: the last hour, the last day, or the last week'},
	}),
	tool('system_uptime', 'system.uptime', 'How long this server has been up'),
	tool('system_device', 'system.device', 'This server’s device and OS'),
	tool('system_osInfo', 'system.osInfo', 'This server’s OS, kernel and Omarchy version, and whether OS or Omarchy updates are waiting (checked, never installed)'),
	tool('system_updateReady', 'system.updateReady', 'Whether this server is ready for an operating-system update: ready, check, or not-ready, with the reasons and the checks that were not run', {}, true),
	tool('system_firewallReach', 'system.firewallReach', 'Who may reach this server. mode is private (home network and Tailscale), public (any address), or unknown. waiting means a change will put itself back unless it is kept.', {}, true),
	tool('system_version', 'system.version', 'The MODC version this server runs'),
	tool('system_checkUpdate', 'system.checkUpdate', 'Whether a newer MODC version is available'),
	tool('system_pollPace', 'system.pollPace', 'How often this server checks each machine. level is normal, low, or ultra. An override is fixed, above, or below. listLevel is the fastest pace used for lists. effective is the pace that applies to one machine.', {}, true),
	tool('system_powerProfile', 'system.powerProfile', 'This server’s power profile: power-saver, balanced, or performance, and which of those this computer offers', {}, true),
	tool('system_getHostname', 'system.getHostname', 'This server’s hostname'),
	tool('system_getIpAddresses', 'system.getIpAddresses', 'This server’s IP addresses'),
	tool('apps_list', 'apps.list', 'Apps installed on this server, including which computer each one is on, its state, and its ports'),
	tool('apps_updates', 'apps.updates', 'Installed apps that have a newer version in the app store'),
	tool('appStore_app', 'appStore.app', 'One app from the store', {appId: {type: 'string', description: 'App id'}}),
	tool('appStore_search', 'appStore.registry', 'Search the app store', {
		q: {type: 'string', description: 'Search text'},
		category: {type: 'string'},
		limit: {type: 'integer', description: 'Max results, 1–24'},
	}),
	tool('machines_list', 'machines.list', 'This server, with its name and uptime, then the virtual machines on this server and on joined computers, with the notes written on each one. The first row is this server and is not started, stopped, or moved as a virtual machine.'),
	tool('machines_details', 'machines.details', 'One virtual machine. Includes guest IP addresses when the guest reports them', {id: {type: 'string', description: 'Machine id'}}),
	tool('machines_stats', 'machines.stats', 'Live CPU, memory, network, and disk rates for virtual machines. netIn and netOut are bytes per second. Pass id for one machine.', {id: {type: 'string', description: 'Machine id from machines_list'}}),
	tool('machines_node', 'machines.node', 'The computer that hosts virtual machines: processor, memory, and free disk. Pass a machine id when that machine is on another computer.', {id: {type: 'string', description: 'Machine id. Omit for this server'}}),
	tool('machines_backups', 'machines.backups', 'Backups kept for virtual machines', {id: {type: 'string', description: 'Machine id. Omit for every machine'}}),
	tool('machines_tasks', 'machines.tasks', 'Recent tasks on virtual machines, and whether each one finished'),
	tool('machines_addresses', 'fleet.addresses', 'IP addresses of this server, each virtual machine, and each system container. The owner also gets each joined computer. A virtual machine with no address shares this server’s network. A joined computer with no address has not reported one yet.'),
	tool('network_map', 'network.map', 'The network map: the router, this server, each joined computer, and the virtual machines, containers, and apps that run on each. Includes addresses, and whether each machine is online.', {}, true),
	tool('machines_osImages', 'machines.osImages', 'Operating system images available for a new machine'),
	tool('machines_capabilities', 'machines.capabilities', 'What this server can give a virtual machine'),
	tool('machines_movePreview', 'machines.movePreview', 'Whether a virtual machine can move to a computer, and whether a live move is allowed. Call this before machines_move.', {
		id: {type: 'string', description: 'Machine id from machines_list'},
		hostId: {type: 'string', description: 'Destination computer id from swarm_list, or server for this server'},
	}, true),
	tool('containers_movePreview', 'containers.movePreview', 'Whether a system container can move to a computer, and whether a live move is allowed. Call this before containers_move.', {
		name: {type: 'string', description: 'Container name'},
		hostId: {type: 'string', description: 'Computer it is on now. Omit when only one computer has that name'},
		toHostId: {type: 'string', description: 'Destination computer id from swarm_list, or server'},
	}, true),
	tool('apps_movePreview', 'apps.movePreview', 'Whether an App Store app can move to another computer. The app stops while it moves. Call this before apps_move.', {
		appId: {type: 'string', description: 'App id from apps_list'},
		fromHostId: {type: 'string', description: 'Computer it is on now: server, or a computer id from swarm_list'},
		toHostId: {type: 'string', description: 'Destination computer id from swarm_list, or server'},
	}, true),
	tool('transfers_list', 'transfers.list', 'File, clip, and guest transfers, with state and how far along each one is'),
	tool('clips_list', 'clips.list', 'Clips in the clip book'),
	tool('containers_status', 'containers.status', 'Whether system containers (LXC/Incus) are set up on this server'),
	tool('containers_list', 'containers.list', 'System containers (LXC) on this server — machines that share this server’s kernel, not App Store apps. Includes each container’s IP addresses, memory, and disk limit'),
	tool('containers_stats', 'containers.stats', 'Recent CPU, memory, and network rate for each system container. rxKBs and txKBs are kilobytes per second', {}, true),
	tool('containers_backups', 'containers.backups', 'Backups kept for system containers. Pass name for one container.', {
		name: {type: 'string', description: 'Container name. Omit for every container on this server'},
		hostId: {type: 'string', description: 'Computer the container is on, when it is not this server'},
	}, true),
	tool('usb_list', 'usb.list', 'USB serial and Zigbee sticks plugged into this server, and which app or virtual machine holds each one'),
	tool('swarm_list', 'swarm.list', 'Computers joined to this server. Each one includes connectorUpdate: installed and available checksums for the connector and each helper that computer may run, including a helper that is missing', {}, true),
	tool('swarm_alerts', 'swarm.alerts', 'Active health alerts across joined computers (offline nodes, high disk usage, high temperature, waiting updates, outdated connectors)', {}, true),
	tool('swarm_expectedFullDisks', 'swarm.expectedFullDisks', 'Disks the owner has said are meant to be full, so their full-disk alert stays quiet. Each carries atPercent: how full that disk was when the owner accepted it. The alert comes back if the disk gets fuller than that', {}, true),
	tool('alerts_out', 'alertsOut.get', 'Where this server sends alerts (kind, host, level, resolved, on). The address stays hidden.', {}, true),
	tool('swarm_history', 'swarm.history', 'Recent CPU, memory, disk, GPU and temperature history for one joined computer', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		range: {type: 'string', enum: ['1h', '24h'], description: 'Time window: 1h or 24h'},
	}, true),
	tool('swarm_storage_status', 'swarm.storage.status', 'Whether storage helper and ZFS are available on a joined computer', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
	}, true),
	tool('swarm_storage_disks', 'swarm.storage.disks', 'Live disks on a joined computer, including unmounted extra drives. Use this for mount state; swarm_list metrics only show mounted filesystems.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
	}, true),
	tool('swarm_storage_pools', 'swarm.storage.pools', 'Storage pools (Btrfs/ZFS) on a joined computer', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
	}, true),
	tool('swarm_services_list', 'swarm.services.list', 'User systemd services, failed system units, and containers on a joined computer', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
	}, true),
	tool('swarm_service_logs', 'swarm.services.logs', 'Recent logs for a service or container on a joined computer', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		kind: {type: 'string', enum: ['user', 'system', 'container']},
		name: {type: 'string', description: 'Unit or container name'},
		lines: {type: 'integer', description: 'Number of lines (10-1000)'},
	}, true),
	tool('swarm_files_list', 'swarm.files.list', 'List files and folders inside /Home or /Pools on a joined computer', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		path: {type: 'string', description: 'Virtual path such as /Home or /Pools'},
	}, true),
	tool('swarm_backups_status', 'backups.computers', 'Backup schedule and status for joined computers', {}, true),
	tool('omarchy_plugins', 'omarchy.plugins', 'Omarchy plugins that can be installed', {
		q: {type: 'string'},
		limit: {type: 'integer'},
	}),
	tool('omarchy_listBackgrounds', 'omarchy.backgrounds', 'List this machine’s wallpaper and background images, grouped by Omarchy theme. Use this when they ask which wallpapers exist.', {
		theme: {type: 'string', description: 'Theme slug; omit for every theme'},
	}),
	tool('home_places', 'home.places', 'The place saved for each machine: its name, and latitude and longitude when they are set. machineId is a virtual machine id, a computer id, or server'),
	tool('home_linkSpeeds', 'home.linkSpeeds', 'The link speed saved for each machine, in megabits per second. This is capacity someone set, not the live receive and transmit rate', {}, true),
	tool('home_signIns', 'home.signIns', 'People signed in on running virtual machines and on computers that are online', {}, true),
	tool('home_requests', 'home.requests', 'Apps that finished a request in the last hour, and when'),
	tool('storage_status', 'storage.status', 'Whether this server can manage disks, and whether ZFS is available'),
	tool('storage_disks', 'storage.disks', 'Disks on this server, including drives that are not mounted'),
	tool('storage_pools', 'storage.pools', 'Storage pools on this server'),
	tool('backups_status', 'backups.status', 'This server’s own backup: whether it is set up, the schedule, and the last run. The saved password stays out of this result', {}, true),
	tool('system_services', 'system.services.list', 'User services, failed system units, and app containers on this server', {}, true),
	tool('kubernetes_cluster', 'kubernetes.cluster', 'Nodes and workloads in this server’s Kubernetes (k3s) cluster, read from the owner’s kubeconfig', {}, true),
	tool('system_service_logs', 'system.services.logs', 'Recent logs for a service or app container on this server', {
		kind: {type: 'string', enum: ['user', 'system', 'container']},
		name: {type: 'string', description: 'Unit or container name'},
		lines: {type: 'integer', description: 'Number of lines (10-1000)'},
	}, true),
	tool('tailscale_status', 'tailscale.status', 'Tailscale on this server: whether it is up, this server’s Tailscale addresses, and each peer’s addresses and bytes sent and received. The sign-in link is left out. needsSignIn is true when Tailscale is waiting for the person to finish on the Tailscale screen', {}, true),
	tool('appearance_list', 'appearance.list', 'Where to change this app’s Appearance. Theme is colour. Shape is Round or Square, not a theme.'),
	tool('notifications_get', 'notifications.get', 'Notifications waiting on this server'),
]

export const WRITE_TOOLS = [
	mutation('apps_install', 'apps.install', 'Install an app', {appId: {type: 'string'}}, false, ['appId']),
	mutation('apps_start', 'apps.start', 'Start an app', {appId: {type: 'string'}}, false, ['appId']),
	mutation('apps_stop', 'apps.stop', 'Stop an app', {appId: {type: 'string'}}, false, ['appId']),
	mutation('apps_restart', 'apps.restart', 'Restart an app', {appId: {type: 'string'}}, false, ['appId']),
	mutation('apps_uninstall', 'apps.uninstall', 'Uninstall an app', {appId: {type: 'string'}}, false, ['appId']),
	mutation('apps_update', 'apps.update', 'Update an app', {appId: {type: 'string'}}, false, ['appId']),
	mutation('apps_move', 'apps.move', 'Move an App Store app onto this server or another joined computer. Call apps_movePreview first. The app stops, its data is copied, and it starts on the new computer.', {
		appId: {type: 'string', description: 'App id'},
		fromHostId: {type: 'string', description: 'Computer it is on now. server is this server'},
		toHostId: {type: 'string', description: 'Destination computer id, or server'},
	}, true, ['appId', 'fromHostId', 'toHostId']),
	mutation('machines_create', 'machines.create', 'Create a virtual machine', {
		name: {type: 'string'},
		osId: {type: 'string'},
		cores: {type: 'integer'},
		memoryGb: {type: 'integer'},
		diskSizeGb: {type: 'integer'},
		username: {type: 'string'},
		hostId: {type: 'string', description: 'Computer to create it on: server, or an id from swarm_list. Omit for this server'},
	}, false, ['name', 'osId']),
	mutation('machines_start', 'machines.start', 'Start a virtual machine', {id: {type: 'string'}}, false, ['id']),
	mutation('machines_stop', 'machines.stop', 'Shut down a virtual machine: it is asked to power off, like pressing its power button. If it is still on after the time set in its options (3 minutes unless changed; it can also be set to keep waiting), it is turned off and unsaved work inside it is lost. Tell the user this before calling it. A paused machine must be resumed first.', {id: {type: 'string'}}, false, ['id']),
	mutation('machines_restart', 'machines.restart', 'Restart a virtual machine', {id: {type: 'string'}}, false, ['id']),
	mutation('machines_uninstall', 'machines.uninstall', 'Remove a virtual machine', {id: {type: 'string'}}, false, ['id']),
	mutation('machines_move', 'machines.move', 'Move a virtual machine onto this server or another joined computer. Call machines_movePreview first. Offline leaves it shut down on the destination. Live moves it while it is running, only when the preview allows that.', {
		id: {type: 'string', description: 'Machine id'},
		hostId: {type: 'string', description: 'Destination computer id, or server'},
		mode: {type: 'string', enum: ['offline', 'live']},
	}, true, ['id', 'hostId', 'mode']),
	mutation('machines_updateSettings', 'machines.updateSettings', 'Change a virtual machine’s port forwards', {
		id: {type: 'string'},
		portForwards: {
			type: 'array',
			items: {
				type: 'object',
				properties: {
					id: {type: 'string'},
					protocol: {type: 'string', enum: ['tcp', 'udp']},
					hostPort: {type: 'integer'},
					guestPort: {type: 'integer'},
				},
			},
		},
	}, false, ['id', 'portForwards']),
	mutation('containers_start', 'containers.start', 'Start a system container (LXC)', {name: {type: 'string', description: 'Container name'}}, true, ['name']),
	mutation('containers_stop', 'containers.stop', 'Shut down a system container (LXC)', {name: {type: 'string', description: 'Container name'}}, true, ['name']),
	mutation('containers_restart', 'containers.restart', 'Restart a system container (LXC)', {name: {type: 'string', description: 'Container name'}}, true, ['name']),
	mutation('containers_create', 'containers.create', 'Create a system container (LXC) on this server or a joined computer. The person types the root password on the Approve card.', {
		name: {type: 'string', description: 'Lowercase name'},
		image: {type: 'string', description: 'Library alias such as debian/12, or template:modc/name'},
		cpus: {type: 'integer'},
		memoryMiB: {type: 'integer'},
		diskGiB: {type: 'integer'},
		autostart: {type: 'boolean'},
		sshKey: {type: 'string', description: 'SSH public key for root (ssh-ed25519, ssh-rsa, or ecdsa). Never a private key.'},
		hostId: {type: 'string', description: 'Computer to create it on: server, or an id from swarm_list. Omit for this server'},
		connector: {type: 'boolean', description: 'Install the connector in the new container. It runs as that container’s root.'},
	}, true, ['name', 'image']),
	mutation('containers_delete', 'containers.delete', 'Delete a system container (LXC)', {name: {type: 'string', description: 'Container name'}}, true, ['name']),
	mutation('containers_move', 'containers.move', 'Move a system container onto this server or another joined computer. Call containers_movePreview first. Offline leaves it shut down. Live moves it while it is running, only when the preview allows that.', {
		name: {type: 'string', description: 'Container name'},
		hostId: {type: 'string', description: 'Computer it is on now, when more than one has that name'},
		toHostId: {type: 'string', description: 'Destination computer id, or server'},
		mode: {type: 'string', enum: ['offline', 'live']},
	}, true, ['name', 'toHostId', 'mode']),
	mutation('containers_installConnector', 'containers.installConnector', 'Install the connector inside a system container so Files and Terminal can use it. The connector runs as that container’s root.', {
		name: {type: 'string', description: 'Container name'},
	}, true, ['name']),
	mutation('transfers_resume', 'transfers.resume', 'Resume a paused file or clip transfer', {id: {type: 'string', description: 'Transfer id from transfers_list'}}, false, ['id']),
	mutation('clips_paste', 'clips.paste', 'Paste a clip onto this server, a joined computer, or into a system container. A folder bigger than a container disk is refused before the copy starts.', {
		id: {type: 'string', description: 'Clip id from clips_list'},
		dest: {
			type: 'object',
			description: 'Where it goes. folder is a path such as /Home. computer is a joined computer id. For a container, set container to the host id, containerName to the container, and folder to the path inside it.',
			properties: {
				folder: {type: 'string'},
				computer: {type: 'string'},
				container: {type: 'string'},
				containerName: {type: 'string'},
			},
		},
	}, false, ['id', 'dest']),
	mutation('usb_attach', 'usb.attach', 'Bind a host USB serial or Zigbee stick to one virtual machine or app on this server. Exclusive: only one guest can hold a stick. A running app may need a restart.', {
		deviceId: {type: 'string', description: 'Stable USB id from usb_list'},
		guest: {
			type: 'object',
			properties: {
				kind: {type: 'string', enum: ['machine', 'app'], description: 'machine = VM, app = container'},
				id: {type: 'string', description: 'Machine or app id'},
			},
			required: ['kind', 'id'],
		},
	}, true, ['deviceId', 'guest']),
	mutation('usb_detach', 'usb.detach', 'Unbind a host USB stick from the app or virtual machine that holds it. A running app may need a restart.', {
		deviceId: {type: 'string', description: 'Stable USB id from usb_list'},
	}, true, ['deviceId']),
	mutation('swarm_wake', 'swarm.wake', 'Wake a powered-off joined computer with Wake-on-LAN. Packets go out from this server and every joined computer that is on. Not a virtual machine, and not over Tailscale alone.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
	}, true, ['id']),
	mutation('swarm_action', 'swarm.action', 'Install a plugin, set a theme, or reboot another joined computer — not this server’s Round or Square shape', {
		id: {type: 'string'},
		name: {type: 'string', enum: ['plugin-install', 'plugin-remove', 'theme-set', 'reboot']},
		pluginId: {type: 'string'},
		theme: {type: 'string'},
	}, true, ['id', 'name']),
	mutation('swarm_rename', 'swarm.rename', 'Rename a joined computer', {id: {type: 'string'}, name: {type: 'string'}}, true, ['id', 'name']),
	mutation('swarm_setExpectedFullDisk', 'swarm.setExpectedFullDisk', 'Say a disk on a joined computer is meant to be full — an archive, a finished library, a drive that is only read from — so its full-disk alert stops. The server records how full that disk is right now; a percent in this call is not stored. The alert comes back if the disk gets fuller than that reading. The computer has to be online and the disk has to have a reading. Send percent null to clear it.', {
		machineId: {type: 'string', description: 'Computer id from swarm_list'},
		mount: {type: 'string', description: 'Mount path from the disks in swarm_list metrics, such as /mnt/archive'},
		percent: {type: ['integer', 'null'], description: 'Null clears the acknowledgement. Any other value is ignored; the live reading is stored.'},
	}, true, ['machineId', 'mount']),
	mutation('swarm_update_connector', 'swarm.updateConnector', 'Download the current connector files onto one joined computer and reconnect it. Use this when that computer’s connectorUpdate is not current, and also when the person asks to refresh a connector that is already up to date.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
	}, true, ['id']),
	mutation('swarm_update_connectors', 'swarm.updateAllConnectors', 'Download the current connector files onto every joined computer that is behind, then reconnect each one. Skips computers that are offline, not allowed to be managed, or already current.', {}, true),
	mutation('desktop_setLayout', 'desktop.setLayout', 'Set this server’s Shape: Round (gnome: floating, rounded corners; was called Ubuntu) or Square (hyprland: tiling, square corners; was called Hyprland). Not a swarm theme and not omarchy_setTheme. Does not change phone or desktop layout.', {
		shell: {type: 'string', enum: ['gnome', 'hyprland'], description: 'gnome = Round, floating, rounded. hyprland = Square, tiling, square.'},
	}),
	mutation('omarchy_setTheme', 'omarchy.setTheme', 'Set this machine’s Omarchy theme colours. Use this only when they want colours and not a wallpaper change.', {slug: {type: 'string'}}, true),
	mutation('omarchy_setBackground', 'omarchy.setBackground', 'Change this machine’s desktop wallpaper and the web app background. If they also want that theme’s colours, pass the theme slug — do not also call omarchy_setTheme. Use this whenever they ask to change the wallpaper, background, backdrop, picture, or theme plus wallpaper. The person picks the image on the Approve card.', {
		theme: {type: 'string', description: 'Theme slug whose pictures to show'},
		id: {type: 'string', description: 'Background id to pre-select (16 hex characters)'},
	}, true),
	mutation('omarchy_installPlugin', 'omarchy.installPlugin', 'Install an Omarchy plugin', {id: {type: 'string'}}, true, ['id']),
	mutation('omarchy_removePlugin', 'omarchy.removePlugin', 'Remove an Omarchy plugin', {id: {type: 'string'}}, true, ['id']),
	mutation('home_setPlace', 'home.setPlace', 'Set the place saved for a machine. machineId is a virtual machine id, a computer id, or server. name is the place name. Pass latitude and longitude together, or neither.', {
		machineId: {type: 'string', description: 'Virtual machine id, computer id, or server'},
		name: {type: 'string', description: 'Place name'},
		lat: {type: 'number', description: 'Latitude, from -90 to 90. Omit unless lon is set too'},
		lon: {type: 'number', description: 'Longitude, from -180 to 180. Omit unless lat is set too'},
	}, true, ['machineId', 'name']),
	mutation('home_setLinkSpeed', 'home.setLinkSpeed', 'Set or clear the link speed saved for a machine, in megabits. null clears it. This is capacity, not the live rate. machineId is a virtual machine id, a computer id, or server.', {
		machineId: {type: 'string', description: 'Virtual machine id, computer id, or server'},
		megabits: {type: ['integer', 'null'], description: 'Whole megabits, or null to clear'},
	}, true, ['machineId', 'megabits']),
	mutation('machines_backup', 'machines.backup', 'Back up a virtual machine. id is the machine from machines_list. notes are optional, up to 500 characters.', {
		id: {type: 'string', description: 'Machine id from machines_list'},
		notes: {type: 'string', description: 'Optional note, up to 500 characters'},
	}, false, ['id']),
	mutation('machines_restoreBackup', 'machines.restoreBackup', 'Restore a virtual machine backup as a new machine. backupId comes from machines_backups. name is the new machine’s name. Omit it to use a free name.', {
		backupId: {type: 'string', description: 'Backup id from machines_backups'},
		name: {type: 'string', description: 'Name for the new machine'},
	}, false, ['backupId']),
	mutation('containers_backup', 'containers.backup', 'Back up a system container to a file on the computer that hosts it. name is the container. hostId is that computer when it is not this server.', {
		name: {type: 'string', description: 'Container name'},
		hostId: {type: 'string', description: 'Computer it is on. Omit for this server'},
	}, true, ['name']),
	mutation('containers_restoreBackup', 'containers.restoreBackup', 'Restore a system container backup as a new container. file comes from containers_backups. as is the new name. Refused when that name already exists.', {
		file: {type: 'string', description: 'Backup file from containers_backups'},
		as: {type: 'string', description: 'Name for the new container'},
		hostId: {type: 'string', description: 'Computer that holds the backup. Omit for this server'},
	}, true, ['file', 'as']),
	mutation('backups_runNow', 'backups.runNow', 'Run this server’s backup now.', {}, true),
	mutation('backups_restoreApp', 'backups.restoreApp', 'Restore an app’s data from this server’s backup. snapshotId is the backup. appId is the installed app. The app stops while its data is replaced.', {
		snapshotId: {type: 'string', description: 'Snapshot id from this server’s backup'},
		appId: {type: 'string', description: 'App id from apps_list'},
	}, true, ['snapshotId', 'appId']),
	mutation('backups_runComputer', 'backups.runComputer', 'Run a joined computer’s backup now. id is the computer from swarm_list. Its folders must already be chosen.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
	}, true, ['id']),
	mutation('backups_restoreComputer', 'backups.restoreComputer', 'Restore a joined computer from one of its backups. id is the computer from swarm_list. snapshotId is the backup. Files on that computer are replaced from the backup.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		snapshotId: {type: 'string', description: 'Snapshot id from that computer’s backups'},
	}, true, ['id', 'snapshotId']),
	mutation('system_services_control', 'system.services.control', 'Start, stop, or restart a user service or an app container on this server. System units are read-only.', {
		kind: {type: 'string', enum: ['user', 'container'], description: 'user service or app container. System units cannot be changed'},
		name: {type: 'string', description: 'Unit or container name from system_services'},
		action: {type: 'string', enum: ['start', 'stop', 'restart']},
	}, true, ['kind', 'name', 'action']),
	mutation('storage_mount', 'storage.mount', 'Mount a drive on this server. device is the drive path from storage_disks. Refuses the system disk.', {
		device: {type: 'string', description: 'Drive path from storage_disks'},
	}, true, ['device']),
	mutation('storage_unmount', 'storage.unmount', 'Unmount a drive on this server. device is the drive path from storage_disks. Refuses the system disk.', {
		device: {type: 'string', description: 'Drive path from storage_disks'},
	}, true, ['device']),
	mutation('storage_setSleep', 'storage.setSleep', 'Set how long a drive on this server waits before it sleeps. 0 never sleeps. The screen offers 0, 20, 60, or 240 minutes.', {
		device: {type: 'string', description: 'Drive path from storage_disks'},
		minutes: {type: 'integer', enum: [0, 20, 60, 240], description: '0 never sleeps'},
	}, true, ['device', 'minutes']),
	mutation('storage_scrub', 'storage.scrub', 'Check a pool on this server for errors and repair a block where a good copy exists. The pool stays usable.', {
		name: {type: 'string', description: 'Pool name from storage_pools'},
		kind: {type: 'string', enum: ['btrfs', 'zfs']},
	}, true, ['name', 'kind']),
	mutation('storage_createPool', 'storage.createPool', 'Create a pool on this server from blank drives. Those drives are formatted into the pool.', {
		name: {type: 'string', description: 'Pool name: a letter, then a-z, 0-9, and -'},
		fs: {type: 'string', enum: ['btrfs', 'zfs']},
		profile: {type: 'string', enum: ['single', 'raid1', 'raid10', 'stripe', 'mirror', 'raidz1', 'raidz2'], description: 'Layout for the filesystem'},
		devices: {type: 'array', items: {type: 'string'}, description: 'Blank drive paths from storage_disks'},
	}, true, ['name', 'fs', 'profile', 'devices']),
	mutation('storage_addToPool', 'storage.addToPool', 'Add a blank drive to a pool on this server. The drive is formatted into the pool.', {
		name: {type: 'string', description: 'Pool name'},
		device: {type: 'string', description: 'Blank drive path from storage_disks'},
	}, true, ['name', 'device']),
	mutation('storage_importPool', 'storage.importPool', 'Import an existing pool on this server. Nothing on it is erased. A Btrfs pool needs name and uuid. A ZFS pool’s uuid starts with zfs:. force is only for a ZFS pool last used by another system.', {
		name: {type: 'string', description: 'Name to give a Btrfs pool'},
		uuid: {type: 'string', description: 'Pool uuid. ZFS uuids start with zfs:'},
		force: {type: 'boolean', description: 'Import a ZFS pool last used by another system'},
	}, true, ['uuid']),
	mutation('storage_format', 'storage.format', 'Format a drive on this server. This erases everything on that drive. filesystem blank wipes it, ext4 is a Linux filesystem, and exfat also works with Windows and macOS. Refuses the system disk, a pool member, and a mounted disk.', {
		device: {type: 'string', description: 'Drive path from storage_disks'},
		filesystem: {type: 'string', enum: ['blank', 'ext4', 'exfat']},
	}, true, ['device', 'filesystem']),
	mutation('storage_forgetPool', 'storage.forgetPool', 'Stop mounting a pool on this server at startup and unmount it. Nothing on the drives is erased, and the pool can be imported again.', {
		name: {type: 'string', description: 'Pool name'},
		kind: {type: 'string', enum: ['btrfs', 'zfs']},
	}, true, ['name', 'kind']),
	mutation('swarm_storage_mount', 'swarm.storage.mount', 'Mount a drive on a joined computer. id is the computer from swarm_list. device is the drive path from swarm_storage_disks.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		device: {type: 'string', description: 'Drive path from swarm_storage_disks'},
	}, true, ['id', 'device']),
	mutation('swarm_storage_unmount', 'swarm.storage.unmount', 'Unmount a drive on a joined computer. id is the computer from swarm_list. device is the drive path from swarm_storage_disks.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		device: {type: 'string', description: 'Drive path from swarm_storage_disks'},
	}, true, ['id', 'device']),
	mutation('swarm_storage_setSleep', 'swarm.storage.setSleep', 'Set how long a drive on a joined computer waits before it sleeps. 0 never sleeps. The screen offers 0, 20, 60, or 240 minutes.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		device: {type: 'string', description: 'Drive path from swarm_storage_disks'},
		minutes: {type: 'integer', enum: [0, 20, 60, 240], description: '0 never sleeps'},
	}, true, ['id', 'device', 'minutes']),
	mutation('swarm_storage_scrub', 'swarm.storage.scrub', 'Check a pool on a joined computer for errors and repair a block where a good copy exists. The pool stays usable.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		name: {type: 'string', description: 'Pool name from swarm_storage_pools'},
		kind: {type: 'string', enum: ['btrfs', 'zfs']},
	}, true, ['id', 'name', 'kind']),
	mutation('swarm_storage_createPool', 'swarm.storage.createPool', 'Create a pool on a joined computer from blank drives. Those drives are formatted into the pool.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		name: {type: 'string', description: 'Pool name: a letter, then a-z, 0-9, and -'},
		fs: {type: 'string', enum: ['btrfs', 'zfs']},
		profile: {type: 'string', enum: ['single', 'raid1', 'raid10', 'stripe', 'mirror', 'raidz1', 'raidz2']},
		devices: {type: 'array', items: {type: 'string'}, description: 'Blank drive paths from swarm_storage_disks'},
	}, true, ['id', 'name', 'fs', 'profile', 'devices']),
	mutation('swarm_storage_addToPool', 'swarm.storage.addToPool', 'Add a blank drive to a pool on a joined computer. The drive is formatted into the pool.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		name: {type: 'string', description: 'Pool name'},
		device: {type: 'string', description: 'Blank drive path'},
	}, true, ['id', 'name', 'device']),
	mutation('swarm_storage_importPool', 'swarm.storage.importPool', 'Import an existing pool on a joined computer. Nothing on it is erased. A Btrfs pool needs name and uuid. A ZFS pool’s uuid starts with zfs:.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		name: {type: 'string', description: 'Name to give a Btrfs pool'},
		uuid: {type: 'string', description: 'Pool uuid. ZFS uuids start with zfs:'},
		force: {type: 'boolean', description: 'Import a ZFS pool last used by another system'},
	}, true, ['id', 'uuid']),
	mutation('swarm_storage_format', 'swarm.storage.format', 'Format a drive on a joined computer. This erases everything on that drive. filesystem blank wipes it, ext4 is a Linux filesystem, and exfat also works with Windows and macOS.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		device: {type: 'string', description: 'Drive path from swarm_storage_disks'},
		filesystem: {type: 'string', enum: ['blank', 'ext4', 'exfat']},
	}, true, ['id', 'device', 'filesystem']),
	mutation('swarm_storage_forgetPool', 'swarm.storage.forgetPool', 'Stop mounting a pool on a joined computer at startup and unmount it. Nothing on the drives is erased, and the pool can be imported again.', {
		id: {type: 'string', description: 'Computer id from swarm_list'},
		name: {type: 'string', description: 'Pool name'},
		kind: {type: 'string', enum: ['btrfs', 'zfs']},
	}, true, ['id', 'name', 'kind']),
	mutation('tailscale_login', 'tailscale.login', 'Start Tailscale sign-in on this server. The sign-in link stays on the Tailscale screen. It is not returned here.', {}, true),
	mutation('tailscale_logout', 'tailscale.logout', 'Sign this server out of Tailscale. It leaves the tailnet until someone signs in again.', {}, true),
	mutation('tailscale_setPrefs', 'tailscale.setPrefs', 'Change Tailscale preferences on this server. Send only the settings that should change. An auth key is not accepted. An exit node and advertising as an exit node cannot both be on.', {
		wantRunning: {type: 'boolean', description: 'Whether Tailscale should be running'},
		acceptDns: {type: 'boolean'},
		acceptRoutes: {type: 'boolean'},
		runSsh: {type: 'boolean', description: 'Tailscale SSH'},
		shieldsUp: {type: 'boolean'},
		exitNodeAllowLan: {type: 'boolean'},
		exitNodeId: {type: 'string', description: 'Peer id from tailscale_status, or empty to clear the exit node'},
		advertiseExitNode: {type: 'boolean'},
		subnetRoutes: {type: 'array', items: {type: 'string'}, description: 'CIDR routes. Do not include 0.0.0.0/0 or ::/0'},
		controlUrl: {type: 'string', description: 'Control server URL'},
	}, true),
	mutation('system_restart', 'system.restart', 'Restart this server', {}, true),
	mutation('system_shutdown', 'system.shutdown', 'Shut down this server', {}, true),
]

const readByName = new Map(READ_TOOLS.map((t) => [t.name, t]))
const writeByName = new Map(WRITE_TOOLS.map((t) => [t.name, t]))

export function toolsFor(role) {
	const owner = role === 'owner'
	return [...READ_TOOLS, ...WRITE_TOOLS].filter((t) => owner || !t.ownerOnly)
}

export function openAiTools(role) {
	return toolsFor(role).map((t) => ({
		type: 'function',
		function: {name: t.name, description: t.description, parameters: t.parameters},
	}))
}

export function coerceDeskShell(value) {
	const tokens = String(value ?? '').trim().toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
	if (tokens.some((t) => ['gnome', 'ubuntu', 'floating', 'rounded', 'round'].includes(t))) return 'gnome'
	if (tokens.some((t) => ['hyprland', 'hypr', 'tiling', 'tiled', 'square'].includes(t))) return 'hyprland'
	return null
}

export function appearanceCatalog() {
	return {
		appearance: {
			where: 'Settings → Appearance',
			note: 'Theme sets colours. Background is the picture or a solid colour. Accent is one colour for the app and the desktop. Shape is separate.',
		},
		themes: [
			{id: 'horizon', name: 'Horizon', look: 'Colours from the wallpaper'},
			{id: 'custom', name: 'Your photo', look: 'Colours from your photo'},
			{id: 'mocha', name: 'Midnight', look: 'Dark palette'},
			{id: 'tokyo', name: 'Neon', look: 'Dark palette'},
			{id: 'gruvbox', name: 'Ember', look: 'Warm palette'},
			{id: 'latte', name: 'Daylight', look: 'Light palette'},
			{id: 'linen', name: 'Linen', look: 'Warm off-white palette'},
			{id: 'sky', name: 'Sky', look: 'Pale blue palette'},
			{id: 'omarchy', name: 'Omarchy', look: 'This server’s Omarchy colours'},
		],
		panelStyle: {
			where: 'Settings → Appearance',
			note: 'Theme does not set the panels. Shape is Round or Square.',
			styles: [
				{id: 'yaru', name: 'Yaru', note: 'Ubuntu’s look: solid dark panels'},
				{id: 'glass', name: 'Glass', note: 'Frosted, see-through panels'},
				{id: 'graphite', name: 'Graphite', note: 'Flat and crisp, no blur'},
				{id: 'daylight', name: 'Daylight', note: 'Light top bar, dock and menus'},
			],
		},
		layout: {
			where: 'Settings → Appearance',
			note: 'Shape. Round uses rounded corners, and on the desktop it floats windows over a dock. Square uses square corners, and on the desktop it tiles windows and hides the dock. Choosing a shape does not change phone or desktop.',
			options: [
				{id: 'gnome', name: 'Round'},
				{id: 'hyprland', name: 'Square'},
			],
		},
	}
}

export function filterAppStore(registry, input = {}) {
	const raw = Math.floor(Number(input?.limit))
	const limit = Math.min(24, Math.max(1, Number.isFinite(raw) && raw > 0 ? raw : 12))
	const q = String(input?.q ?? '').trim().toLowerCase()
	const category = String(input?.category ?? '').trim().toLowerCase()
	const apps = []
	for (const store of Array.isArray(registry) ? registry : []) {
		for (const a of store?.apps ?? []) apps.push(a)
	}
	return apps.filter((a) => {
		if (category && String(a?.category ?? '').toLowerCase() !== category) return false
		if (!q) return true
		return `${a?.id ?? ''} ${a?.name ?? ''} ${a?.tagline ?? ''}`.toLowerCase().includes(q)
	}).slice(0, limit).map((a) => ({
		id: a?.id,
		name: a?.name,
		tagline: a?.tagline,
		category: a?.category,
		version: a?.version,
	}))
}

export function lookupTool(name) {
	return readByName.get(name) ?? null
}

export function writeTool(name) {
	return writeByName.get(name) ?? null
}

function narrowDeclared(schema, value) {
	if (schema?.type === 'object' && schema.properties && value && typeof value === 'object' && !Array.isArray(value)) return pickDeclared(schema.properties, value)
	return value
}

function pickDeclared(props, src) {
	const out = {}
	const value = src && typeof src === 'object' && !Array.isArray(src) ? src : {}
	for (const key of Object.keys(props)) if (Object.hasOwn(value, key)) out[key] = narrowDeclared(props[key], value[key])
	return out
}

export function declaredArgs(spec, args) {
	const props = spec?.parameters?.properties
	if (!props || typeof props !== 'object') return {}
	return pickDeclared(props, args)
}

export function isWriteTool(name) {
	return writeByName.has(name)
}

export function badWriteArgs(spec, args) {
	const check = (schema, value, path) => {
		const declared = schema?.type
		const types = Array.isArray(declared) ? declared : declared ? [declared] : []
		if (value === null && types.includes('null')) return null
		const type = types.find((t) => t !== 'null')
		const here = path || 'the call'
		if (Array.isArray(schema?.enum) && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.join(', ')}`
		if (type === 'string' && typeof value !== 'string') return `${path} must be text`
		if (type === 'integer' && !(Number.isInteger(value) || (typeof value === 'string' && /^\d+$/.test(value.trim())))) return `${path} must be a whole number`
		if (type === 'number' && !(typeof value === 'number' && Number.isFinite(value))) return `${path} must be a number`
		if (type === 'boolean' && typeof value !== 'boolean') return `${path} must be yes or no`
		if (type === 'array') {
			if (!Array.isArray(value)) return `${path} must be a list`
			for (let i = 0; i < value.length; i++) {
				const bad = check(schema.items, value[i], `${path}[${i}]`)
				if (bad) return bad
			}
		}
		if (type === 'object') {
			if (!value || typeof value !== 'object' || Array.isArray(value)) return `${here} must be an object`
			for (const key of schema.required ?? []) {
				const v = value[key]
				const sub = schema.properties?.[key]
				const nullOk = Array.isArray(sub?.type) && sub.type.includes('null')
				if (v === undefined || (v === null && !nullOk) || (typeof v === 'string' && !v.trim())) return `${path ? `${path}.` : ''}${key} is required`
			}
			for (const [key, sub] of Object.entries(schema.properties ?? {})) {
				if (value[key] === undefined) continue
				const bad = check(sub, value[key], path ? `${path}.${key}` : key)
				if (bad) return bad
			}
		}
		return null
	}
	const bad = check(spec?.parameters, args && typeof args === 'object' ? args : {}, '')
	if (bad) return bad
	if (spec?.name === 'clips_paste') {
		const dest = args?.dest
		const keys = Object.keys(spec.parameters?.properties?.dest?.properties ?? {})
		const place = keys.some((key) => typeof dest?.[key] === 'string' && dest[key].trim())
		if (!place) return 'dest needs a folder, computer, or container'
	}
	if (spec?.name === 'home_setPlace') {
		const hasLat = args?.lat != null && args.lat !== ''
		const hasLon = args?.lon != null && args.lon !== ''
		if (hasLat !== hasLon) return 'Give both latitude and longitude, or neither'
	}
	if (spec?.name === 'home_setLinkSpeed') {
		const speed = args?.megabits
		if (speed !== null && !(typeof speed === 'number' && Number.isInteger(speed) && speed >= 1)) return 'Link speed is a whole number of megabits, or null to clear it'
	}
	if (spec?.name === 'tailscale_setPrefs') {
		const keys = Object.keys(spec.parameters?.properties ?? {})
		if (!keys.some((key) => args?.[key] !== undefined)) return 'Choose a Tailscale setting'
	}
	if (spec?.name === 'storage_createPool' || spec?.name === 'swarm_storage_createPool') {
		if (!Array.isArray(args?.devices) || !args.devices.some((d) => typeof d === 'string' && d.trim())) return 'Choose a drive'
	}
	if ((spec?.name === 'storage_importPool' || spec?.name === 'swarm_storage_importPool') && typeof args?.uuid === 'string' && !args.uuid.startsWith('zfs:')) {
		if (typeof args?.name !== 'string' || !args.name.trim()) return 'A Btrfs pool needs a name'
	}
	return null
}
