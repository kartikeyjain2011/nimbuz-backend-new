-- The store account a player proved is theirs, and the last time that store said they own a game.
-- Never a password or a token: only the store's public account number, and "owned" for single games.
CREATE TABLE "StoreAccount" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "launcher" "GameLauncher" NOT NULL,
    "externalId" TEXT NOT NULL,
    "name" TEXT,
    "linkedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StoreAccount_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "StoreAccount_steam_id" CHECK ("launcher" <> 'steam' OR "externalId" ~ '^7656119[0-9]{10}$')
);
CREATE UNIQUE INDEX "StoreAccount_userId_launcher_key" ON "StoreAccount"("userId", "launcher");
-- one store account, one player: a library can't be lent to everyone
CREATE UNIQUE INDEX "StoreAccount_launcher_externalId_key" ON "StoreAccount"("launcher", "externalId");
ALTER TABLE "StoreAccount" ADD CONSTRAINT "StoreAccount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "OwnershipCheck" (
    "userId" TEXT NOT NULL,
    "launcher" "GameLauncher" NOT NULL,
    "productId" TEXT NOT NULL,
    "how" TEXT NOT NULL,
    "checkedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OwnershipCheck_pkey" PRIMARY KEY ("userId", "launcher", "productId"),
    CONSTRAINT "OwnershipCheck_how" CHECK ("how" IN ('library', 'free'))
);
ALTER TABLE "OwnershipCheck" ADD CONSTRAINT "OwnershipCheck_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
