import type { Customer } from "../domain/customer";

/**
 * Fictional demonstration customers. The identifiers, postal codes and
 * amounts are invented and do not refer to any real person or account.
 */
export const CUSTOMERS: readonly Customer[] = [
  { kundennummer: "48213", plz: "50667", abschlag: 80 },
  { kundennummer: "73904", plz: "70173", abschlag: 120 },
];

/**
 * Returns the customer only if BOTH Kundennummer and PLZ match exactly.
 * Returns null otherwise, without revealing which of the two was wrong.
 */
export function authenticateCustomer(
  kundennummer: string,
  plz: string,
): Customer | null {
  return (
    CUSTOMERS.find(
      (customer) => customer.kundennummer === kundennummer && customer.plz === plz,
    ) ?? null
  );
}

/**
 * Looks up a customer by id (the Kundennummer) after authentication has
 * already succeeded. Never use this to authenticate.
 */
export function findCustomerById(customerId: string): Customer | null {
  return CUSTOMERS.find((customer) => customer.kundennummer === customerId) ?? null;
}
