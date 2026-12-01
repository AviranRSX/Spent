import type { LedgerRole, PropertyLedger } from "./ledger";

export interface PropertyDetail {
  label: string;
  value: string;
}

export interface Property {
  id: number;
  name: string;
  purchaseDate: string | null;
  details: PropertyDetail[];
}

export interface PropertyInput {
  name: string;
  purchaseDate: string | null;
}

export interface PropertyPatch {
  name?: string;
  purchaseDate?: string | null;
  details?: PropertyDetail[];
}

export interface PropertyEntryInput {
  date: string;
  type: LedgerRole;
  amount: number;
  description: string | null;
}

export interface PropertyEntry extends PropertyEntryInput {
  id: number;
  propertyId: number;
}

export interface RealEstateResponse {
  property: Property | null;
  ledger: PropertyLedger | null;
}
