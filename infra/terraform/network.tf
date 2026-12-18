# ---------------------------------------------------------------- optional private networking
# enable_private_networking = true:
#   - Container Apps environment injected in a VNet subnet,
#   - PostgreSQL Flexible Server in a delegated subnet (VNet integration),
#   - private endpoints + private DNS for Blob, Key Vault, Service Bus, Foundry.

resource "azurerm_virtual_network" "main" {
  count               = var.enable_private_networking ? 1 : 0
  name                = "vnet-${local.base}"
  location            = local.region
  resource_group_name = azurerm_resource_group.main.name
  address_space       = [var.vnet_address_space]
  tags                = local.tags
}

resource "azurerm_subnet" "apps" {
  count                = var.enable_private_networking ? 1 : 0
  name                 = "snet-apps"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main[0].name
  address_prefixes     = [cidrsubnet(var.vnet_address_space, 7, 0)] # /23

  delegation {
    name = "container-apps"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "postgres" {
  count                = var.enable_private_networking ? 1 : 0
  name                 = "snet-postgres"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main[0].name
  address_prefixes     = [cidrsubnet(var.vnet_address_space, 8, 2)]

  delegation {
    name = "postgres"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "endpoints" {
  count                = var.enable_private_networking ? 1 : 0
  name                 = "snet-endpoints"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main[0].name
  address_prefixes     = [cidrsubnet(var.vnet_address_space, 8, 3)]
}

resource "azurerm_private_dns_zone" "postgres" {
  count               = var.enable_private_networking ? 1 : 0
  name                = "${var.name}-${var.environment}.private.postgres.database.azure.com"
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "postgres" {
  count               = var.enable_private_networking ? 1 : 0
  name                = "postgres"
  private_dns_zone_id = azurerm_private_dns_zone.postgres[0].id
  virtual_network_id  = azurerm_virtual_network.main[0].id
}

locals {
  private_endpoints = var.enable_private_networking ? {
    blob = {
      resource_id = azurerm_storage_account.main.id
      subresource = "blob"
      dns_zone    = "privatelink.blob.core.windows.net"
    }
    vault = {
      resource_id = azurerm_key_vault.main.id
      subresource = "vault"
      dns_zone    = "privatelink.vaultcore.azure.net"
    }
    servicebus = {
      resource_id = azurerm_servicebus_namespace.main.id
      subresource = "namespace"
      dns_zone    = "privatelink.servicebus.windows.net"
    }
    foundry = {
      resource_id = azurerm_cognitive_account.foundry.id
      subresource = "account"
      dns_zone    = "privatelink.openai.azure.com"
    }
  } : {}
}

resource "azurerm_private_dns_zone" "endpoints" {
  for_each            = local.private_endpoints
  name                = each.value.dns_zone
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "endpoints" {
  for_each            = local.private_endpoints
  name                = each.key
  private_dns_zone_id = azurerm_private_dns_zone.endpoints[each.key].id
  virtual_network_id  = azurerm_virtual_network.main[0].id
}

resource "azurerm_private_endpoint" "endpoints" {
  for_each            = local.private_endpoints
  name                = "pe-${local.base}-${each.key}"
  location            = local.region
  resource_group_name = azurerm_resource_group.main.name
  subnet_id           = azurerm_subnet.endpoints[0].id
  tags                = local.tags

  private_service_connection {
    name                           = "psc-${each.key}"
    private_connection_resource_id = each.value.resource_id
    subresource_names              = [each.value.subresource]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [azurerm_private_dns_zone.endpoints[each.key].id]
  }
}
