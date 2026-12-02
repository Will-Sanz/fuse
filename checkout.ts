export interface Cart {
  subtotalCents: number;
  couponCents: number;
}

export function merchandiseTotal(cart: Cart): number {
  return cart.subtotalCents - cart.couponCents;
}

export function shippingFee(cart: Cart): number {
  return merchandiseTotal(cart) >= 10000 ? 0 : 1000;
}

export function orderTotal(cart: Cart): number {
  return merchandiseTotal(cart) + shippingFee(cart);
}
