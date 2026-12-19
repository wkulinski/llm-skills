#!/usr/bin/env bash

# Shared helper for loading repository-level environment files.
# This file is the single source of truth for resolving tool entrypoints.
# Usage:
#   source "<repo>/.agents/skills/_shared/scripts/env-load.sh"
#   resolve_tool_cmd <tool_name> [fallback1 fallback2 ...]

__repo_env_loaded_root=""

_source_repo_env_file() {
    [ -f "$1" ] || return 0

    local had_allexport=0 load_status=0
    case "$-" in
        *a*) had_allexport=1 ;;
    esac
    set -a
    # shellcheck disable=SC1090
    . "$1" || load_status=$?
    if [ "$had_allexport" -eq 0 ]; then
        set +a
    fi
    return "$load_status"
}

load_repo_env() {
    local repo_root="${1:-}"
    local app_env=""

    if [ -z "$repo_root" ]; then
        repo_root="$(git rev-parse --show-toplevel 2>/dev/null || true)"
    fi

    if [ -z "$repo_root" ] || [ ! -d "$repo_root" ]; then
        return 0
    fi

    _source_repo_env_file "$repo_root/.env" || return $?
    app_env="${APP_ENV:-dev}"
    if [ "$app_env" != "test" ]; then
        _source_repo_env_file "$repo_root/.env.local" || return $?
    fi
    _source_repo_env_file "$repo_root/.env.${app_env}" || return $?
    _source_repo_env_file "$repo_root/.env.${app_env}.local"
}

ensure_repo_env_loaded() {
    local repo_root="${1:-}"

    if [ -z "$repo_root" ]; then
        repo_root="$(git rev-parse --show-toplevel 2>/dev/null || true)"
    fi

    if [ -z "$repo_root" ] || [ ! -d "$repo_root" ]; then
        return 0
    fi

    if [ "${__repo_env_loaded_root:-}" = "$repo_root" ]; then
        return 0
    fi

    load_repo_env "$repo_root" || return $?
    __repo_env_loaded_root="$repo_root"
}

# Profile activation contract: _shared/references/project-profiles.md.
resolve_stack_profile() {
    ensure_repo_env_loaded "${1:-}" || return $?

    local profile="${SKILLS_STACK_PROFILE:-generic}"
    case "$profile" in
        generic | php-symfony-postgres) ;;
        *)
            printf '%s\n' 'SKILLS_STACK_PROFILE_INVALID: expected generic or php-symfony-postgres' >&2
            return 2
            ;;
    esac

    if [ "$profile" = "generic" ] && [ "${CQRS_MONOLITH_STANDARD_OVERRIDES:-0}" = "1" ]; then
        printf '%s\n' 'CQRS_OVERRIDE_REQUIRES_PHP_PROFILE: select php-symfony-postgres explicitly' >&2
        return 2
    fi

    printf '%s\n' "$profile"
}

resolve_tool_cmd() {
    local tool_name="${1:-}"
    shift || true

    if [ -z "$tool_name" ]; then
        return 1
    fi

    local candidate=""
    local prefix=""

    ensure_repo_env_loaded || return $?

    if [ -n "${BIN_PATH:-}" ]; then
        prefix="${BIN_PATH%/}"
        if [ -n "$prefix" ]; then
            case "$prefix" in
                /*) candidate="${prefix}/${tool_name}" ;;
                *) candidate="./${prefix#./}/${tool_name}" ;;
            esac
            if [ -x "$candidate" ]; then
                printf '%s\n' "$candidate"
                return 0
            fi
        fi
    fi

    for candidate in "$@"; do
        [ -n "$candidate" ] || continue
        case "$candidate" in
            */* | .*)
                if [ -x "$candidate" ]; then
                    printf '%s\n' "$candidate"
                    return 0
                fi
                ;;
            *)
                if command -v "$candidate" >/dev/null 2>&1; then
                    printf '%s\n' "$candidate"
                    return 0
                fi
                ;;
        esac
    done

    if command -v "$tool_name" >/dev/null 2>&1; then
        printf '%s\n' "$tool_name"
        return 0
    fi

    return 1
}
