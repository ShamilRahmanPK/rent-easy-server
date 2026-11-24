-- AlterTable
ALTER TABLE `FileAsset` ADD COLUMN `maintenanceId` VARCHAR(191) NULL,
    MODIFY `kind` ENUM('property_photo', 'unit_photo', 'ownership_document', 'avatar', 'id_document', 'transfer_document', 'maintenance_photo') NOT NULL;

-- CreateTable
CREATE TABLE `SavedHome` (
    `userId` VARCHAR(191) NOT NULL,
    `unitId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `SavedHome_unitId_idx`(`unitId`),
    PRIMARY KEY (`userId`, `unitId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SavedSearch` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `query` TEXT NOT NULL,
    `alerts` BOOLEAN NOT NULL DEFAULT true,
    `lastCheckedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `SavedSearch_userId_idx`(`userId`),
    INDEX `SavedSearch_alerts_lastCheckedAt_idx`(`alerts`, `lastCheckedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `MaintenanceRequest` (
    `id` VARCHAR(191) NOT NULL,
    `tenancyId` VARCHAR(191) NOT NULL,
    `unitId` VARCHAR(191) NOT NULL,
    `reportedById` VARCHAR(191) NOT NULL,
    `category` ENUM('plumbing', 'electrical', 'aircon', 'appliance', 'structure', 'pest', 'internet', 'other') NOT NULL,
    `priority` ENUM('low', 'normal', 'urgent') NOT NULL DEFAULT 'normal',
    `title` VARCHAR(160) NOT NULL,
    `description` TEXT NOT NULL,
    `status` ENUM('Open', 'Acknowledged', 'InProgress', 'Resolved', 'Closed', 'Cancelled') NOT NULL DEFAULT 'Open',
    `resolvedAt` DATETIME(3) NULL,
    `closedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `MaintenanceRequest_unitId_status_idx`(`unitId`, `status`),
    INDEX `MaintenanceRequest_reportedById_idx`(`reportedById`),
    INDEX `MaintenanceRequest_tenancyId_idx`(`tenancyId`),
    INDEX `MaintenanceRequest_status_createdAt_idx`(`status`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `MaintenanceComment` (
    `id` VARCHAR(191) NOT NULL,
    `requestId` VARCHAR(191) NOT NULL,
    `authorId` VARCHAR(191) NOT NULL,
    `message` TEXT NULL,
    `statusChange` ENUM('Open', 'Acknowledged', 'InProgress', 'Resolved', 'Closed', 'Cancelled') NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `MaintenanceComment_requestId_createdAt_idx`(`requestId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Lease` (
    `id` VARCHAR(191) NOT NULL,
    `tenancyId` VARCHAR(191) NOT NULL,
    `status` ENUM('Draft', 'Sent', 'Signed', 'Cancelled') NOT NULL DEFAULT 'Draft',
    `landlordId` VARCHAR(191) NOT NULL,
    `landlordName` VARCHAR(191) NOT NULL,
    `tenantName` VARCHAR(191) NOT NULL,
    `premises` TEXT NOT NULL,
    `monthlyRent` DECIMAL(12, 2) NOT NULL,
    `securityDeposit` DECIMAL(12, 2) NULL,
    `advanceMonths` INTEGER NOT NULL DEFAULT 1,
    `startDate` DATE NOT NULL,
    `endDate` DATE NULL,
    `dueDay` INTEGER NOT NULL DEFAULT 1,
    `noticePeriodMonths` INTEGER NOT NULL DEFAULT 1,
    `utilities` ENUM('NotIncluded', 'Partly', 'AllIncluded') NOT NULL DEFAULT 'NotIncluded',
    `petsAllowed` BOOLEAN NOT NULL DEFAULT false,
    `smokingAllowed` BOOLEAN NOT NULL DEFAULT false,
    `houseRules` TEXT NULL,
    `additionalTerms` TEXT NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `sentAt` DATETIME(3) NULL,
    `landlordSignedAt` DATETIME(3) NULL,
    `landlordSignedName` VARCHAR(191) NULL,
    `tenantSignedAt` DATETIME(3) NULL,
    `tenantSignedName` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Lease_tenancyId_key`(`tenancyId`),
    INDEX `Lease_status_idx`(`status`),
    INDEX `Lease_landlordId_idx`(`landlordId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `FileAsset_maintenanceId_idx` ON `FileAsset`(`maintenanceId`);

-- AddForeignKey
ALTER TABLE `FileAsset` ADD CONSTRAINT `FileAsset_maintenanceId_fkey` FOREIGN KEY (`maintenanceId`) REFERENCES `MaintenanceRequest`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SavedHome` ADD CONSTRAINT `SavedHome_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SavedHome` ADD CONSTRAINT `SavedHome_unitId_fkey` FOREIGN KEY (`unitId`) REFERENCES `Unit`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SavedSearch` ADD CONSTRAINT `SavedSearch_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaintenanceRequest` ADD CONSTRAINT `MaintenanceRequest_tenancyId_fkey` FOREIGN KEY (`tenancyId`) REFERENCES `Tenancy`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaintenanceRequest` ADD CONSTRAINT `MaintenanceRequest_unitId_fkey` FOREIGN KEY (`unitId`) REFERENCES `Unit`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaintenanceRequest` ADD CONSTRAINT `MaintenanceRequest_reportedById_fkey` FOREIGN KEY (`reportedById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaintenanceComment` ADD CONSTRAINT `MaintenanceComment_requestId_fkey` FOREIGN KEY (`requestId`) REFERENCES `MaintenanceRequest`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `MaintenanceComment` ADD CONSTRAINT `MaintenanceComment_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Lease` ADD CONSTRAINT `Lease_tenancyId_fkey` FOREIGN KEY (`tenancyId`) REFERENCES `Tenancy`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Lease` ADD CONSTRAINT `Lease_landlordId_fkey` FOREIGN KEY (`landlordId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Lease` ADD CONSTRAINT `Lease_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

