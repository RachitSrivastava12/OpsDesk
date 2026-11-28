-- Additive: a ticket can wait for the customer's reply (agent asked for information).
ALTER TYPE "TicketStatus" ADD VALUE 'WAITING_CUSTOMER';
