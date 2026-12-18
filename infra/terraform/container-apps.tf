# ---------------------------------------------------------------- Container Apps
resource "azurerm_container_app_environment" "main" {
  name                       = "cae-${local.base}"
  location                   = local.region
  resource_group_name        = azurerm_resource_group.main.name
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
  infrastructure_subnet_id   = var.enable_private_networking ? azurerm_subnet.apps[0].id : null
  tags                       = local.tags

  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

locals {
  # Images: the bootstrap image until the deploy workflow pushes real ones.
  web_image    = var.image_tag == "bootstrap" ? var.bootstrap_image : "${azurerm_container_registry.main.login_server}/atlas-web:${var.image_tag}"
  worker_image = var.image_tag == "bootstrap" ? var.bootstrap_image : "${azurerm_container_registry.main.login_server}/atlas-worker:${var.image_tag}"

  pg_host = azurerm_postgresql_flexible_server.main.fqdn

  # Shared, non-secret configuration (see .env.example for the meaning).
  common_env = {
    NODE_ENV                              = "production"
    AI_MODE                               = "azure"
    AUTH_MODE                             = "entra"
    DATABASE_SSL                          = "true"
    DATABASE_ENTRA_AUTH                   = "true"
    QUEUE_DRIVER                          = "servicebus"
    SERVICE_BUS_FQDN                      = "${azurerm_servicebus_namespace.main.name}.servicebus.windows.net"
    SERVICE_BUS_QUEUE                     = azurerm_servicebus_queue.ingestion.name
    STORAGE_DRIVER                        = "azure"
    AZURE_STORAGE_ACCOUNT_URL             = azurerm_storage_account.main.primary_blob_endpoint
    AZURE_STORAGE_CONTAINER               = azurerm_storage_container.documents.name
    AZURE_OPENAI_BASE_URL                 = "${trimsuffix(azurerm_cognitive_account.foundry.endpoint, "/")}/openai/v1"
    AZURE_OPENAI_CHAT_DEPLOYMENT          = azurerm_cognitive_deployment.chat.name
    AZURE_OPENAI_ROUTER_DEPLOYMENT        = azurerm_cognitive_deployment.chat.name
    AZURE_OPENAI_EMBEDDING_DEPLOYMENT     = azurerm_cognitive_deployment.embedding.name
    AZURE_OPENAI_EMBEDDING_DIMENSIONS     = tostring(var.foundry_embedding_model.dimensions)
    FX_PROVIDER                           = "frankfurter"
    APPLICATIONINSIGHTS_CONNECTION_STRING = azurerm_application_insights.main.connection_string
    LOG_CONTENT                           = "false"
  }
}

resource "azurerm_container_app" "web" {
  name                         = "ca-${local.base}-web"
  container_app_environment_id = azurerm_container_app_environment.main.id
  resource_group_name          = azurerm_resource_group.main.name
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"
  tags                         = local.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.web.id]
  }

  registry {
    server   = azurerm_container_registry.main.login_server
    identity = azurerm_user_assigned_identity.web.id
  }

  secret {
    name                = "auth-secret"
    key_vault_secret_id = azurerm_key_vault_secret.auth_secret.versionless_id
    identity            = azurerm_user_assigned_identity.web.id
  }

  secret {
    name                = "entra-client-secret"
    key_vault_secret_id = azurerm_key_vault_secret.entra_client_secret.versionless_id
    identity            = azurerm_user_assigned_identity.web.id
  }

  ingress {
    external_enabled = true
    target_port      = var.image_tag == "bootstrap" ? 80 : 3000
    transport        = "auto"

    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas = 1
    max_replicas = 5

    container {
      name   = "web"
      image  = local.web_image
      cpu    = 1
      memory = "2Gi"

      dynamic "env" {
        for_each = merge(local.common_env, {
          # Managed identity user name in PostgreSQL = identity display name.
          DATABASE_URL                   = "postgres://${azurerm_user_assigned_identity.web.name}@${local.pg_host}:5432/atlas"
          WORKER_DATABASE_URL            = "postgres://${azurerm_user_assigned_identity.web.name}@${local.pg_host}:5432/atlas"
          AZURE_CLIENT_ID                = azurerm_user_assigned_identity.web.client_id
          AUTH_MICROSOFT_ENTRA_ID_ID     = var.entra_client_id
          AUTH_MICROSOFT_ENTRA_ID_ISSUER = "https://login.microsoftonline.com/${var.entra_tenant_id}/v2.0"
          AUTH_TRUST_HOST                = "true"
          OTEL_SERVICE_NAME              = "atlas-web"
        })
        content {
          name  = env.key
          value = env.value
        }
      }

      env {
        name        = "AUTH_SECRET"
        secret_name = "auth-secret"
      }

      env {
        name        = "AUTH_MICROSOFT_ENTRA_ID_SECRET"
        secret_name = "entra-client-secret"
      }

      liveness_probe {
        transport = "HTTP"
        path      = "/api/health"
        port      = var.image_tag == "bootstrap" ? 80 : 3000
      }
    }

    http_scale_rule {
      name                = "http"
      concurrent_requests = "50"
    }
  }

  depends_on = [azurerm_role_assignment.acr_pull, azurerm_role_assignment.kv_secrets_user]
}

resource "azurerm_container_app" "worker" {
  name                         = "ca-${local.base}-worker"
  container_app_environment_id = azurerm_container_app_environment.main.id
  resource_group_name          = azurerm_resource_group.main.name
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"
  tags                         = local.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.worker.id]
  }

  registry {
    server   = azurerm_container_registry.main.login_server
    identity = azurerm_user_assigned_identity.worker.id
  }

  template {
    # Keep one replica for scheduled connector syncs; KEDA adds replicas
    # when the ingestion queue grows.
    min_replicas = 1
    max_replicas = 5

    container {
      name   = "worker"
      image  = local.worker_image
      cpu    = 1
      memory = "2Gi"

      dynamic "env" {
        for_each = merge(local.common_env, {
          DATABASE_URL        = "postgres://${azurerm_user_assigned_identity.worker.name}@${local.pg_host}:5432/atlas"
          WORKER_DATABASE_URL = "postgres://${azurerm_user_assigned_identity.worker.name}@${local.pg_host}:5432/atlas"
          AZURE_CLIENT_ID     = azurerm_user_assigned_identity.worker.client_id
          WORKER_CONCURRENCY  = "4"
          OTEL_SERVICE_NAME   = "atlas-worker"
        })
        content {
          name  = env.key
          value = env.value
        }
      }
    }

    custom_scale_rule {
      name             = "ingestion-queue"
      custom_rule_type = "azure-servicebus"
      metadata = {
        namespace    = azurerm_servicebus_namespace.main.name
        queueName    = azurerm_servicebus_queue.ingestion.name
        messageCount = "20"
      }
      # KEDA authenticates with the worker's managed identity (no SAS key).
      identity_id = azurerm_user_assigned_identity.worker.id
    }
  }

  depends_on = [azurerm_role_assignment.acr_pull, azurerm_role_assignment.sb_worker]
}
