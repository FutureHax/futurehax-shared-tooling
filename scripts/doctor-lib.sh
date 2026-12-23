# shellcheck shell=bash
# Shared helpers for the bash `doctor` scripts in FutureHax templates.
#
# Source it, do not run it:
#
#   . .shared-tooling/scripts/doctor-lib.sh
#   doctor_begin "My doctor" "$@"
#   set -- ${DOCTOR_ARGS[@]+"${DOCTOR_ARGS[@]}"}   # "$@" without --json
#   doctor_detect_jdk
#   doctor_check_jdk 17
#   pass my.check "Something is fine"
#   doctor_finish
#
# Every result helper takes a check id first:
#
#   pass <id> <message> [description] [severity]
#   fail <id> <message> [description]     severity error, counts as a failure
#   warn <id> <message> [description]     severity warn
#   info <id> <message> [description]     severity info
#
# With --json (or DOCTOR_JSON=1) the human output moves to stderr and
# doctor_finish prints one JSON report on stdout, in the RepoReport shape of the
# FutureHax doctor CLIs:
#
#   { repoPath, generatedAt,
#     results: [{ id, description, severity, passed, message }],
#     summary: { errors, warnings, infos, passed } }
#
# Needs bash 4.1 or newer. Sourcing sets no shell options.

# shellcheck disable=SC2034  # read by the scripts that source this file
DOCTOR_LIB_VERSION=1

DOCTOR_JSON="${DOCTOR_JSON:-0}"
DOCTOR_ROOT="${DOCTOR_ROOT:-$PWD}"
DOCTOR_FAILURES=0
DOCTOR_WARNINGS=0
DOCTOR_INFOS=0
DOCTOR_PASSED=0
DOCTOR_ARGS=()
DOCTOR_JSON_FD=""
_doctor_ids=()
_doctor_descriptions=()
_doctor_severities=()
_doctor_passed=()
_doctor_messages=()

# doctor_begin <title> [script args...]
# Prints the title, takes --json out of the arguments (the rest land in
# DOCTOR_ARGS) and, in JSON mode, sends everything printed from here on to
# stderr so stdout carries only the report.
doctor_begin() {
	local title="${1:-Doctor}" arg
	shift || true
	DOCTOR_ARGS=()
	for arg in "$@"; do
		if [[ "$arg" == "--json" ]]; then
			DOCTOR_JSON=1
		else
			DOCTOR_ARGS+=("$arg")
		fi
	done
	if [[ "$DOCTOR_JSON" == "1" && -z "$DOCTOR_JSON_FD" ]]; then
		exec {DOCTOR_JSON_FD}>&1 1>&2
	fi
	printf '%s\n' "$title"
}

# _doctor_record <id> <description> <severity> <passed> <message>
_doctor_record() {
	_doctor_ids+=("$1")
	_doctor_descriptions+=("$2")
	_doctor_severities+=("$3")
	_doctor_passed+=("$4")
	_doctor_messages+=("$5")
}

pass() {
	printf '  [✓] %s\n' "$2"
	DOCTOR_PASSED=$((DOCTOR_PASSED + 1))
	_doctor_record "$1" "${3:-$2}" "${4:-error}" true "$2"
}

fail() {
	printf '  [✗] %s\n' "$2"
	DOCTOR_FAILURES=$((DOCTOR_FAILURES + 1))
	_doctor_record "$1" "${3:-$2}" error false "$2"
}

warn() {
	printf '  [!] %s\n' "$2"
	DOCTOR_WARNINGS=$((DOCTOR_WARNINGS + 1))
	_doctor_record "$1" "${3:-$2}" warn false "$2"
}

info() {
	printf '  [i] %s\n' "$2"
	DOCTOR_INFOS=$((DOCTOR_INFOS + 1))
	_doctor_record "$1" "${3:-$2}" info false "$2"
}

# doctor_detect_jdk
# Points JAVA_HOME at the JDK of the installed `javac` when JAVA_HOME is unset
# or names a runtime without a compiler. Records no result.
doctor_detect_jdk() {
	local javac_path
	if command -v javac >/dev/null 2>&1 && { [[ -z "${JAVA_HOME:-}" ]] || [[ ! -x "${JAVA_HOME}/bin/javac" ]]; }; then
		javac_path="$(readlink -f "$(command -v javac)")"
		JAVA_HOME="$(dirname "$(dirname "$javac_path")")"
		export JAVA_HOME
		export PATH="$JAVA_HOME/bin:$PATH"
	fi
}

# Major version of a `javac` (default: the one on PATH), empty when unknown.
doctor_javac_major() {
	"${1:-javac}" -version 2>&1 | awk '{ split($2, v, "."); print v[1]; exit }'
}

# Major version of the `java` runtime on PATH, empty when unknown.
doctor_java_major() {
	java -version 2>&1 | awk -F'[".]' '/version/ { print $2; exit }'
}

# doctor_check_jdk <min-major> [--runtime] [id]
# Fails unless a JDK with javac of at least <min-major> is available. With
# --runtime the `java` on PATH must meet the same minimum.
doctor_check_jdk() {
	local min="$1" runtime=0 id="toolchain.jdk" description javac_bin="" javac_version java_version
	shift
	if [[ "${1:-}" == "--runtime" ]]; then
		runtime=1
		shift
	fi
	id="${1:-$id}"
	description="JDK $min or newer with javac"

	if [[ -n "${JAVA_HOME:-}" && -x "${JAVA_HOME}/bin/javac" ]]; then
		javac_bin="${JAVA_HOME}/bin/javac"
	elif command -v javac >/dev/null 2>&1; then
		javac_bin="javac"
	fi
	if [[ -z "$javac_bin" ]]; then
		fail "$id" "JDK with javac missing (a JRE is not enough); set JAVA_HOME" "$description"
		return 1
	fi
	javac_version="$(doctor_javac_major "$javac_bin")"
	if ! [[ "$javac_version" =~ ^[0-9]+$ ]] || ((javac_version < min)); then
		fail "$id" "JDK $min+ required (found compiler ${javac_version:-unknown})" "$description"
		return 1
	fi
	if ((runtime)); then
		if ! command -v java >/dev/null 2>&1; then
			fail "$id" "Java runtime missing (both java and javac are required)" "$description"
			return 1
		fi
		java_version="$(doctor_java_major)"
		if ! [[ "$java_version" =~ ^[0-9]+$ ]] || ((java_version < min)); then
			fail "$id" "Java $min+ required; runtime=${java_version:-unknown}, compiler=$javac_version" "$description"
			return 1
		fi
		pass "$id" "Java $java_version runtime and Java $javac_version compiler (minimum: $min)" "$description"
		return 0
	fi
	pass "$id" "JDK $javac_version${JAVA_HOME:+ at $JAVA_HOME}" "$description"
}

# doctor_check_gradle_wrapper [id]
doctor_check_gradle_wrapper() {
	local id="${1:-toolchain.gradle-wrapper}" description="Executable Gradle wrapper with its jar and properties"
	if [[ -f gradlew && -x gradlew && -f gradle/wrapper/gradle-wrapper.jar && -f gradle/wrapper/gradle-wrapper.properties ]]; then
		pass "$id" "Executable Gradle wrapper is present" "$description"
	else
		fail "$id" "Gradle wrapper incomplete or gradlew is not executable" "$description"
		return 1
	fi
}

# doctor_check_node <min-major> [id]
# Returns non-zero when Node is missing or too old, so callers can skip checks
# that need it.
doctor_check_node() {
	local min="$1" id="${2:-toolchain.node}" description major
	description="Node.js $min or newer"
	if ! command -v node >/dev/null 2>&1; then
		fail "$id" "Node.js missing" "$description"
		return 1
	fi
	major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)"
	if [[ "$major" =~ ^[0-9]+$ ]] && ((major >= min)); then
		pass "$id" "Node $(node -v)" "$description"
	else
		fail "$id" "Node $min+ required (found $(node -v 2>/dev/null || echo unknown))" "$description"
		return 1
	fi
}

# JSON string body for $1 (no surrounding quotes).
_doctor_json_escape() {
	local s="$1"
	s="${s//\\/\\\\}"
	s="${s//\"/\\\"}"
	s="${s//$'\n'/\\n}"
	s="${s//$'\r'/\\r}"
	s="${s//$'\t'/\\t}"
	s="${s//[[:cntrl:]]/}"
	printf '%s' "$s"
}

# Prints the JSON report for the results recorded so far.
doctor_json_report() {
	local i last=$((${#_doctor_ids[@]} - 1))
	printf '{\n'
	printf '  "repoPath": "%s",\n' "$(_doctor_json_escape "$DOCTOR_ROOT")"
	printf '  "generatedAt": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	if ((last < 0)); then
		printf '  "results": [],\n'
	else
		printf '  "results": [\n'
		for i in "${!_doctor_ids[@]}"; do
			printf '    { "id": "%s", "description": "%s", "severity": "%s", "passed": %s, "message": "%s" }' \
				"$(_doctor_json_escape "${_doctor_ids[$i]}")" \
				"$(_doctor_json_escape "${_doctor_descriptions[$i]}")" \
				"${_doctor_severities[$i]}" \
				"${_doctor_passed[$i]}" \
				"$(_doctor_json_escape "${_doctor_messages[$i]}")"
			if ((i < last)); then printf ',\n'; else printf '\n'; fi
		done
		printf '  ],\n'
	fi
	printf '  "summary": { "errors": %d, "warnings": %d, "infos": %d, "passed": %d }\n' \
		"$DOCTOR_FAILURES" "$DOCTOR_WARNINGS" "$DOCTOR_INFOS" "$DOCTOR_PASSED"
	printf '}\n'
}

# doctor_finish
# Prints the closing summary (and the JSON report in JSON mode), then exits 1
# when any check failed and 0 otherwise. Warnings and infos never fail the run.
doctor_finish() {
	echo
	if ((DOCTOR_FAILURES > 0)); then
		echo "$DOCTOR_FAILURES failure(s), $DOCTOR_WARNINGS warning(s)"
	else
		echo "OK ($DOCTOR_WARNINGS warning(s))"
	fi
	if [[ "$DOCTOR_JSON" == "1" ]]; then
		if [[ -n "$DOCTOR_JSON_FD" ]]; then
			doctor_json_report >&"$DOCTOR_JSON_FD"
		else
			doctor_json_report
		fi
	fi
	if ((DOCTOR_FAILURES > 0)); then
		exit 1
	fi
	exit 0
}
