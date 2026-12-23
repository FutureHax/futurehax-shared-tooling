# Repos that receive the bump-shared-tooling dispatch: every fleet.json entry
# unless it sets "propagate": false. One GitHub repo name per line.
.repos[] | select(.propagate != false) | .repo
