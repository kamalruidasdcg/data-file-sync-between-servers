SYNCING BETWEEN TWO SERVER (NIC AND LAN)

DOWNLOAD SYNC FILE AND DATA RUN SCRIPT COMMAND
NIC : node sync-runner.js --action=download --server=NIC --date=YYYYMMDD
LAN : node sync-runner.js --action=download --server=LAN --date=YYYYMMDD

UPLOAD SYNC FILE AND DATA RUN SCRIPT COMMAND

NIC TO LAN : node sync-runner.js --action=upload --source=NIC --server=LAN --date=YYYYMMDD
LAN TO NIC : node sync-runner.js --action=upload --source=LAN --server=NIC --date=YYYYMMDD