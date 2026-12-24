# Repos a doctor's scheduled compliance audit covers: every fleet.json entry
# for that doctor unless it sets "audit": false. One GitHub repo name per line.
# Usage: jq -r --arg doctor module -f fleet/audit.jq fleet.json
.repos[] | select(.doctor == $doctor and .audit != false) | .repo
