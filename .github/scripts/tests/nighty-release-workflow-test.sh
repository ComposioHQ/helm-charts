#!/usr/bin/env bash

set -euo pipefail

WORKFLOW=".github/workflows/nighty-release.yml"

assert_eq() {
  local name="$1"
  local actual="$2"
  local expected="$3"
  if [[ "${actual}" != "${expected}" ]]; then
    echo "FAIL: ${name}: expected ${expected}, got ${actual}" >&2
    exit 1
  fi
}

assert_contains() {
  local name="$1"
  local needle="$2"
  grep -Fq -- "${needle}" "${WORKFLOW}" || {
    echo "FAIL: ${name}: missing ${needle}" >&2
    exit 1
  }
}

assert_not_contains() {
  local name="$1"
  local needle="$2"
  if grep -Fq -- "${needle}" "${WORKFLOW}"; then
    echo "FAIL: ${name}: unexpectedly found ${needle}" >&2
    exit 1
  fi
}

assert_step_before() {
  local name="$1"
  local first_id="$2"
  local second_name="$3"
  local first_index second_index

  first_index="$(
    yq -r \
      ".jobs.retag-latest-images.steps | to_entries | map(select(.value.id == \"${first_id}\")) | .[0].key" \
      "${WORKFLOW}"
  )"
  second_index="$(
    yq -r \
      ".jobs.retag-latest-images.steps | to_entries | map(select(.value.name == \"${second_name}\")) | .[0].key" \
      "${WORKFLOW}"
  )"

  if [[ "${first_index}" == "null" || "${second_index}" == "null" || "${first_index}" -ge "${second_index}" ]]; then
    echo "FAIL: ${name}: expected ${first_id} before ${second_name}" >&2
    exit 1
  fi
}

assert_job_step_before() {
  local name="$1"
  local job="$2"
  local first_id="$3"
  local second_id="$4"
  local first_index second_index

  first_index="$(
    yq -r \
      ".jobs.${job}.steps | to_entries | map(select(.value.id == \"${first_id}\")) | .[0].key" \
      "${WORKFLOW}"
  )"
  second_index="$(
    yq -r \
      ".jobs.${job}.steps | to_entries | map(select(.value.id == \"${second_id}\")) | .[0].key" \
      "${WORKFLOW}"
  )"

  if [[ "${first_index}" == "null" || "${second_index}" == "null" || "${first_index}" -ge "${second_index}" ]]; then
    echo "FAIL: ${name}: expected ${first_id} before ${second_id}" >&2
    exit 1
  fi
}

assert_eq "release input type" \
  "$(yq -r '.on.workflow_dispatch.inputs.release_type.type' "${WORKFLOW}")" choice
assert_eq "release input default" \
  "$(yq -r '.on.workflow_dispatch.inputs.release_type.default' "${WORKFLOW}")" select-channel
assert_eq "Nightly schedule is owned by Janus" "$(yq -r '.on | has("schedule")' "${WORKFLOW}")" false
assert_eq "release input options" \
  "$(yq -o=json -I=0 '.on.workflow_dispatch.inputs.release_type.options' "${WORKFLOW}")" \
  '["select-channel","glean"]'
assert_contains "release type concurrency group" \
  'group: nighty-release-${{ inputs.release_type }}'
assert_eq "release concurrency cancellation" \
  "$(yq -r '.concurrency.cancel-in-progress' "${WORKFLOW}")" false

assert_contains "config resolver" \
  'bash ./.github/scripts/resolve-release-config.sh'
assert_eq "resolver requires an explicit choice" \
  "$(yq -r '.jobs.release-config.steps[] | select(.id == "config") | .env.RELEASE_TYPE' "${WORKFLOW}")" \
  '${{ inputs.release_type }}'
assert_eq "secrets require validated Glean configuration" \
  "$(yq -r '.jobs.nightly-secrets.if' "${WORKFLOW}")" \
  "needs.release-config.outputs.release_type == 'glean'"
assert_eq "notifications require validated Glean configuration" \
  "$(yq -r '.jobs.notify-nightly-report.if' "${WORKFLOW}")" \
  "always() && needs.release-config.outputs.release_type == 'glean'"
assert_contains "selected chart" \
  'CHART_OCI_REF: ${{ needs.release-config.outputs.chart_oci_ref }}'
assert_contains "selected channel name" \
  'RELEASE_CHANNEL_NAME: ${{ needs.release-config.outputs.channel_name }}'
assert_contains "selected channel id" \
  'RELEASE_CHANNEL_ID: ${{ needs.release-config.outputs.channel_id }}'
assert_contains "selected tag mode" \
  'TAG_CALCULATION_MODE: ${{ needs.release-config.outputs.tag_calculation_mode }}'
assert_eq "promotion channel comes from the resolver" \
  "$(yq -r '.jobs.replicated-release.steps[] | select(.run | contains("replicated release create")) | .env.CHANNEL_NAME' "${WORKFLOW}")" \
  '${{ needs.release-config.outputs.channel_name }}'
assert_eq "only promote to the resolved channel" \
  "$(grep -F -- '--promote' "${WORKFLOW}" | sed -E 's/^[[:space:]]*//; s/[[:space:]]*\\$//')" \
  '--promote "${CHANNEL_NAME}"'

assert_eq "seed channel name output removed" \
  "$(yq -r '.jobs.release-config.outputs.seed_channel_name // "absent"' "${WORKFLOW}")" \
  absent
assert_eq "seed channel id output removed" \
  "$(yq -r '.jobs.release-config.outputs.seed_channel_id // "absent"' "${WORKFLOW}")" \
  absent
assert_eq "seed chart output removed" \
  "$(yq -r '.jobs.release-config.outputs.seed_chart_oci_ref // "absent"' "${WORKFLOW}")" \
  absent
assert_eq "version prefix output" \
  "$(yq -r '.jobs.release-config.outputs.version_prefix' "${WORKFLOW}")" \
  '${{ steps.config.outputs.version_prefix }}'

assert_eq "seed channel name env removed" \
  "$(yq -r '.jobs.retag-latest-images.steps[] | select(.id == "calculate_release_tag") | .env.SEED_CHANNEL_NAME // "absent"' "${WORKFLOW}")" \
  absent
assert_eq "seed channel id env removed" \
  "$(yq -r '.jobs.retag-latest-images.steps[] | select(.id == "calculate_release_tag") | .env.SEED_CHANNEL_ID // "absent"' "${WORKFLOW}")" \
  absent
assert_eq "seed chart env removed" \
  "$(yq -r '.jobs.retag-latest-images.steps[] | select(.id == "calculate_release_tag") | .env.SEED_CHART_OCI_REF // "absent"' "${WORKFLOW}")" \
  absent

assert_eq "release version helper" \
  "$(yq -r '.jobs.retag-latest-images.steps[] | select(.id == "calculate_version") | .run' "${WORKFLOW}")" \
  'bash ./.github/scripts/calculate-release-version.sh'
assert_eq "retag current version output" \
  "$(yq -r '.jobs.retag-latest-images.outputs.current_version' "${WORKFLOW}")" \
  '${{ steps.calculate_version.outputs.current }}'
assert_eq "retag new version output" \
  "$(yq -r '.jobs.retag-latest-images.outputs.new_version' "${WORKFLOW}")" \
  '${{ steps.calculate_version.outputs.new }}'
assert_eq "replicated previous version consumption" \
  "$(yq -r '.jobs.replicated-release.outputs.previous_version' "${WORKFLOW}")" \
  '${{ needs.retag-latest-images.outputs.current_version }}'
assert_eq "replicated new version consumption" \
  "$(yq -r '.jobs.replicated-release.outputs.version' "${WORKFLOW}")" \
  '${{ needs.retag-latest-images.outputs.new_version }}'

expected_harness_env_json='{"RUN_TRIGGER_TESTS":"1","RUN_POLLING_TRIGGER_TESTS":"1","RUN_WEBHOOK_TRIGGER_TESTS":"1","HELM_OCI_CHART_REF":"${{ needs.release-config.outputs.chart_oci_ref }}"}'
assert_eq "fresh-install harness selected chart" \
  "$(yq -r '.jobs.onprem-testbed.steps[] | select(.id == "fresh") | .env.HARNESS_ENV_JSON' "${WORKFLOW}")" \
  "${expected_harness_env_json}"
assert_eq "upgrade harness selected chart" \
  "$(yq -r '.jobs.onprem-testbed.steps[] | select(.id == "upgrade") | .env.HARNESS_ENV_JSON' "${WORKFLOW}")" \
  "${expected_harness_env_json}"

assert_eq "onprem tag token repository scope" \
  "$(yq -r '.jobs.onprem-testbed.steps[] | select(.id == "onprem_app_token") | .env.GITHUB_APP_REPOSITORIES' "${WORKFLOW}")" \
  onprem-testbed
assert_eq "onprem tag token permission scope" \
  "$(yq -r '.jobs.onprem-testbed.steps[] | select(.id == "onprem_app_token") | .env.GITHUB_APP_PERMISSIONS_JSON' "${WORKFLOW}")" \
  '{"contents":"write"}'
assert_eq "onprem tag uses app token" \
  "$(yq -r '.jobs.onprem-testbed.steps[] | select(.id == "tag_onprem_release") | .with."github-token"' "${WORKFLOW}")" \
  '${{ steps.onprem_app_token.outputs.token }}'
assert_eq "onprem tag uses chart version" \
  "$(yq -r '.jobs.onprem-testbed.steps[] | select(.id == "tag_onprem_release") | .env.ONPREM_RELEASE_VERSION' "${WORKFLOW}")" \
  '${{ needs.replicated-release.outputs.version }}'
assert_contains "onprem tag helper checked out" \
  '.github/scripts/create-onprem-release-tag.cjs'
assert_contains "onprem tag uses immutable helper" \
  'createImmutableReleaseTag'
assert_job_step_before "onprem release tag precedes fresh harness" \
  onprem-testbed tag_onprem_release fresh
assert_job_step_before "onprem release tag precedes upgrade harness" \
  onprem-testbed tag_onprem_release upgrade

assert_eq "onprem fresh outcome exposed" \
  "$(yq -r '.jobs.onprem-testbed.outputs.fresh_result' "${WORKFLOW}")" \
  '${{ steps.fresh.outcome }}'
assert_eq "onprem upgrade outcome exposed" \
  "$(yq -r '.jobs.onprem-testbed.outputs.upgrade_result' "${WORKFLOW}")" \
  '${{ steps.upgrade.outcome }}'
assert_contains "summary consumes fixable CVE count" \
  'CVE_FIXABLE_CVES: ${{ needs.cve-scan.outputs.fixable_cves }}'
assert_contains "summary consumes onprem harness outcomes" \
  'ONPREM_FRESH_RESULT: ${{ needs.onprem-testbed.outputs.fresh_result }}'
assert_contains "slack notify renders blocks" \
  'blocks: ${{ steps.summary.outputs.blocks }}'

assert_step_before "version validation precedes AWS credentials" \
  calculate_version "Determine AWS Assume Role ARN"
assert_not_contains "late inline version calculation" \
  'name: Get and bump version'

echo "nighty-release workflow tests passed"
