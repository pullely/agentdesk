terraform {
  required_version = ">= 1.15.0"

  # State lives on the platform (SB1): the runner exports TF_HTTP_* per job, so
  # this block stays empty — no S3 bucket, no AWS role, no workspaces.
  backend "http" {}

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 4.52"
    }
  }
}

# --- Providers ---

# Authenticates via the CLOUDFLARE_API_TOKEN env var (provider-native): the
# token is an orun-managed secret resolved into the job env at run time, so it
# never transits Terraform variables.
provider "cloudflare" {}

# --- Variables (standard Orun parameters) ---

variable "cloudflare_account_id" {
  type        = string
  sensitive   = true
  default     = ""
  description = "Cloudflare account ID (from CLOUDFLARE_ACCOUNT_ID env var)"
}

variable "orgName" {
  type    = string
  default = "sourceplane"
}

variable "owner" {
  type    = string
  default = "sourceplane"
}

variable "repo" {
  type    = string
  default = "cirrus"
}

variable "namespace" {
  type    = string
  default = "sourceplane"
}

variable "namespacePrefix" {
  type    = string
  default = ""
}

variable "lane" {
  type    = string
  default = "verify"
}

variable "environment" {
  type    = string
  default = "stage"
}

variable "component" {
  type    = string
  default = "cloudflare-domain"
}

variable "stackName" {
  type    = string
  default = "cloudflare-domain"
}

variable "terraformDir" {
  type    = string
  default = "terraform"
}

variable "terraformVersion" {
  type    = string
  default = "1.15.3"
}

# --- Domain variables (from intent.yaml env and component parameters) ---

variable "baseDomain" {
  type        = string
  default     = "desky.work"
  description = "Root domain to manage (from BASE_DOMAIN env or component parameter)"
}

variable "zoneMode" {
  type        = string
  default     = "existing"
  description = "Zone management mode: 'id' uses zoneId as given, 'existing' looks the zone up by name, 'managed' creates it"
  validation {
    condition     = contains(["id", "existing", "managed"], var.zoneMode)
    error_message = "zoneMode must be 'id', 'existing' or 'managed'."
  }
}

# The zone's id, for zoneMode "id". The brokered workers-deploy token this
# component runs with can attach Workers custom domains but cannot list zones,
# so the zone (created by hand in the dashboard) is named by id, not looked up.
variable "zoneId" {
  type        = string
  default     = ""
  description = "Cloudflare zone id (zoneMode 'id'). Not a secret."
}

variable "workerNamePrefix" {
  type        = string
  default     = "agentdesk-web-console-next"
  description = "Worker name prefix for the new console; full Worker service name is {prefix}-{environment}"
}

variable "CONSOLE_CUSTOM_DOMAIN" {
  type        = string
  default     = ""
  description = "Custom domain for the console (from CONSOLE_CUSTOM_DOMAIN env var via TF_VAR)"
}

# The API's custom hostname, attached to api-edge exactly as
# CONSOLE_CUSTOM_DOMAIN is attached to the console Worker (the orun-cloud
# pattern). Empty (the dev default) attaches nothing; the workers.dev hostname
# keeps serving alongside a custom domain either way, so Slack event URLs and
# OAuth callbacks registered on workers.dev keep working.
variable "API_CUSTOM_DOMAIN" {
  type        = string
  default     = ""
  description = "Custom domain for the API (api-edge), from API_CUSTOM_DOMAIN via TF_VAR. Empty = not attached."
}

# The two Workers the outside calls directly besides api-edge: agent-mcp (MCP
# clients: Claude Code, claude.ai) and slack-gateway (Slack's event, command
# and interactivity URLs). Same mechanism; empty attaches nothing (AD-51).
variable "MCP_CUSTOM_DOMAIN" {
  type        = string
  default     = ""
  description = "Custom domain for agent-mcp-worker, from MCP_CUSTOM_DOMAIN via TF_VAR. Empty = not attached."
}

variable "SLACK_CUSTOM_DOMAIN" {
  type        = string
  default     = ""
  description = "Custom domain for slack-gateway-worker, from SLACK_CUSTOM_DOMAIN via TF_VAR. Empty = not attached."
}

variable "mcpWorkerNamePrefix" {
  type        = string
  default     = "agentdesk-agent-mcp-worker"
  description = "Worker name prefix for agent-mcp-worker; the environment is appended."
}

variable "slackWorkerNamePrefix" {
  type        = string
  default     = "agentdesk-slack-gateway-worker"
  description = "Worker name prefix for slack-gateway-worker; the environment is appended."
}

# The landing page (apps/landing, AD-52): comma-separated hostnames, e.g.
# "desky.work,www.desky.work" in prod. Empty attaches nothing (AD-53).
variable "LANDING_CUSTOM_DOMAINS" {
  type        = string
  default     = ""
  description = "Comma-separated custom domains for the landing Worker, from LANDING_CUSTOM_DOMAINS via TF_VAR."
}

variable "landingWorkerNamePrefix" {
  type        = string
  default     = "agentdesk-landing"
  description = "Worker name prefix for the landing page; the environment is appended."
}

variable "apiWorkerNamePrefix" {
  type        = string
  default     = "agentdesk-api-edge"
  description = "Worker name prefix for api-edge; the environment is appended."
}

# --- Locals ---

locals {
  console_custom_domain = var.CONSOLE_CUSTOM_DOMAIN
  worker_name           = "${var.workerNamePrefix}-${var.environment}"
  has_custom_domain     = local.console_custom_domain != ""

  api_custom_domain     = var.API_CUSTOM_DOMAIN
  api_worker_name       = "${var.apiWorkerNamePrefix}-${var.environment}"
  has_api_custom_domain = local.api_custom_domain != ""

  mcp_custom_domain       = var.MCP_CUSTOM_DOMAIN
  mcp_worker_name         = "${var.mcpWorkerNamePrefix}-${var.environment}"
  has_mcp_custom_domain   = local.mcp_custom_domain != ""
  slack_custom_domain     = var.SLACK_CUSTOM_DOMAIN
  slack_worker_name       = "${var.slackWorkerNamePrefix}-${var.environment}"
  has_slack_custom_domain = local.slack_custom_domain != ""

  landing_custom_domains = toset([for h in split(",", var.LANDING_CUSTOM_DOMAINS) : trimspace(h) if trimspace(h) != ""])
  landing_worker_name    = "${var.landingWorkerNamePrefix}-${var.environment}"
}

# --- Zone lookup (existing mode) ---

data "cloudflare_zone" "existing" {
  count = var.zoneMode == "existing" ? 1 : 0
  name  = var.baseDomain
}

# --- Zone creation (managed mode) ---

resource "cloudflare_zone" "managed" {
  count      = var.zoneMode == "managed" ? 1 : 0
  account_id = var.cloudflare_account_id
  zone       = var.baseDomain
  plan       = "free"
}

locals {
  zone_id     = var.zoneMode == "id" ? var.zoneId : (var.zoneMode == "existing" ? data.cloudflare_zone.existing[0].id : cloudflare_zone.managed[0].id)
  zone_name   = var.baseDomain
  zone_status = var.zoneMode == "id" ? "not_read" : (var.zoneMode == "existing" ? data.cloudflare_zone.existing[0].status : cloudflare_zone.managed[0].status)
}

# --- Worker custom domain attachments ---
#
# This component was parked until the product had a real domain (desky.work,
# AD-49), so its state is clean: no v4 entry was ever written and no live
# custom-domain resource exists. The baseline's 0085a `removed {}` fence is
# therefore dropped and the v4 `cloudflare_workers_domain` resource is active
# under the ~> 4.52 pin, exactly as in orun-cloud. When the provider moves to
# v5, rename to `cloudflare_workers_custom_domain` with a `moved`/import at
# that time. A Workers custom domain provisions its own DNS record and
# certificate, so nothing else in the zone has to know.

resource "cloudflare_workers_domain" "console" {
  count = local.has_custom_domain ? 1 : 0

  account_id  = var.cloudflare_account_id
  zone_id     = local.zone_id
  hostname    = local.console_custom_domain
  service     = local.worker_name
  environment = "production"
}

resource "cloudflare_workers_domain" "api" {
  count = local.has_api_custom_domain ? 1 : 0

  account_id  = var.cloudflare_account_id
  zone_id     = local.zone_id
  hostname    = local.api_custom_domain
  service     = local.api_worker_name
  environment = "production"
}

resource "cloudflare_workers_domain" "mcp" {
  count = local.has_mcp_custom_domain ? 1 : 0

  account_id  = var.cloudflare_account_id
  zone_id     = local.zone_id
  hostname    = local.mcp_custom_domain
  service     = local.mcp_worker_name
  environment = "production"
}

resource "cloudflare_workers_domain" "slack" {
  count = local.has_slack_custom_domain ? 1 : 0

  account_id  = var.cloudflare_account_id
  zone_id     = local.zone_id
  hostname    = local.slack_custom_domain
  service     = local.slack_worker_name
  environment = "production"
}

resource "cloudflare_workers_domain" "landing" {
  for_each = local.landing_custom_domains

  account_id  = var.cloudflare_account_id
  zone_id     = local.zone_id
  hostname    = each.value
  service     = local.landing_worker_name
  environment = "production"
}

# --- Outputs (non-secret) ---

output "zone_id" {
  description = "Cloudflare zone ID"
  value       = local.zone_id
}

output "zone_name" {
  description = "Cloudflare zone name"
  value       = local.zone_name
}

output "zone_status" {
  description = "Cloudflare zone activation status"
  value       = local.zone_status
}

output "console_custom_domain" {
  description = "Console custom domain hostname"
  value       = local.console_custom_domain
}

output "worker_name" {
  description = "Worker service name bound to the custom domain"
  value       = local.worker_name
}

output "worker_custom_domain_id" {
  description = "ID of the console worker custom domain (if configured)"
  value       = local.has_custom_domain ? cloudflare_workers_domain.console[0].id : "not_configured"
}

output "api_custom_domain" {
  description = "API custom domain hostname"
  value       = local.api_custom_domain
}

output "api_worker_name" {
  description = "api-edge worker service name bound to the API custom domain"
  value       = local.api_worker_name
}

output "api_worker_custom_domain_id" {
  description = "ID of the api-edge worker custom domain (if configured)"
  value       = local.has_api_custom_domain ? cloudflare_workers_domain.api[0].id : "not_configured"
}

output "mcp_custom_domain" {
  description = "agent-mcp-worker custom domain hostname"
  value       = local.mcp_custom_domain
}

output "slack_custom_domain" {
  description = "slack-gateway-worker custom domain hostname"
  value       = local.slack_custom_domain
}

output "landing_custom_domains" {
  description = "Landing page custom domain hostnames"
  value       = sort(tolist(local.landing_custom_domains))
}
