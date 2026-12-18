variable "subscription_id" {
  description = "Target Azure subscription."
  type        = string
}

variable "name" {
  description = "Short workload name used in resource names (lowercase letters and digits)."
  type        = string
  default     = "atlas"

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,11}$", var.name))
    error_message = "Use 3-12 lowercase letters/digits, starting with a letter."
  }
}

variable "environment" {
  description = "Environment suffix (dev, staging, prod)."
  type        = string
  default     = "dev"
}

variable "location" {
  description = "Azure region for all resources. Check model availability for the Foundry deployments in this region."
  type        = string
  default     = "swedencentral"
}

variable "tags" {
  type    = map(string)
  default = { workload = "atlas", managed_by = "terraform" }
}

# ---------------------------------------------------------------- networking
variable "enable_private_networking" {
  description = "Put the Container Apps environment in a VNet and reach PostgreSQL, Key Vault, Storage, Service Bus and Foundry through private endpoints. Off by default to keep the example cheap and readable."
  type        = bool
  default     = false
}

variable "vnet_address_space" {
  type    = string
  default = "10.40.0.0/16"
}

# ---------------------------------------------------------------- PostgreSQL
variable "postgres_version" {
  description = "PostgreSQL major version on Flexible Server (check the versions offered in your region)."
  type        = string
  default     = "18"
}

variable "postgres_sku" {
  description = "Flexible Server SKU. Burstable is fine for a pilot; use General Purpose for HNSW builds on real corpora."
  type        = string
  default     = "B_Standard_B2s"
}

variable "postgres_storage_mb" {
  type    = number
  default = 32768
}

variable "postgres_entra_admin_object_id" {
  description = "Object id of the Entra user or group administering PostgreSQL (creates the app/worker database principals after provisioning)."
  type        = string
}

variable "postgres_entra_admin_name" {
  description = "Display name (UPN or group name) of that administrator."
  type        = string
}

# ---------------------------------------------------------------- Foundry
variable "foundry_chat_model" {
  description = "Chat model and version to deploy. Verify availability and retirement dates for your region before applying."
  type        = object({ name = string, version = string, sku = string, capacity = number })
  default     = { name = "gpt-5.4-mini", version = "2026-03-17", sku = "GlobalStandard", capacity = 50 }
}

variable "foundry_embedding_model" {
  description = "Embedding model and version to deploy."
  type        = object({ name = string, version = string, sku = string, capacity = number, dimensions = number })
  default     = { name = "text-embedding-3-small", version = "1", sku = "Standard", capacity = 120, dimensions = 1536 }
}

# ---------------------------------------------------------------- apps
variable "image_tag" {
  description = "Tag of the atlas-web and atlas-worker images in the registry (set by the deploy workflow)."
  type        = string
  default     = "bootstrap"
}

variable "bootstrap_image" {
  description = "Public placeholder image used until the first real image has been pushed to ACR."
  type        = string
  default     = "mcr.microsoft.com/k8se/quickstart:latest"
}

variable "entra_client_id" {
  description = "Client id of the Entra app registration used for user sign-in (Auth.js). Created outside this module."
  type        = string
}

variable "entra_tenant_id" {
  type = string
}

variable "github_repository" {
  description = "owner/repo allowed to deploy through OIDC federation (no stored Azure secret)."
  type        = string
  default     = "kiru42/atlas-rag"
}

variable "github_environment" {
  description = "GitHub environment whose jobs may assume the deploy identity."
  type        = string
  default     = "dev"
}
