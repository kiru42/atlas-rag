terraform {
  required_version = ">= 1.9"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 5.16"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.9"
    }
  }

  # Example remote state (create the storage account once, out of band):
  # backend "azurerm" {
  #   resource_group_name  = "rg-atlas-tfstate"
  #   storage_account_name = "<tfstate account>"
  #   container_name       = "tfstate"
  #   key                  = "atlas.dev.tfstate"
  #   use_azuread_auth     = true
  # }
}

provider "azurerm" {
  features {
    key_vault {
      purge_soft_delete_on_destroy = false
    }
  }
  subscription_id     = var.subscription_id
  storage_use_azuread = true
}
