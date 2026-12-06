-- AlterTable
ALTER TABLE `MaintenanceRequest` ADD COLUMN `approval` ENUM('NotAsked', 'NotNeeded', 'Asked', 'Approved', 'Declined') NOT NULL DEFAULT 'NotAsked',
    ADD COLUMN `approvalAt` DATETIME(3) NULL,
    ADD COLUMN `approvalNote` VARCHAR(300) NULL,
    ADD COLUMN `chargeInvoiceId` VARCHAR(40) NULL,
    ADD COLUMN `cost` DECIMAL(12, 2) NULL,
    ADD COLUMN `costAt` DATETIME(3) NULL,
    ADD COLUMN `costNote` VARCHAR(300) NULL,
    ADD COLUMN `estimate` DECIMAL(12, 2) NULL,
    ADD COLUMN `payer` ENUM('owner', 'tenant') NULL,
    ADD COLUMN `vendor` VARCHAR(120) NULL;

-- AlterTable
ALTER TABLE `PayoutLine` ADD COLUMN `maintenanceId` VARCHAR(191) NULL,
    MODIFY `kind` ENUM('rent', 'fee', 'adjustment', 'repair') NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX `PayoutLine_maintenanceId_key` ON `PayoutLine`(`maintenanceId`);

-- AddForeignKey
ALTER TABLE `PayoutLine` ADD CONSTRAINT `PayoutLine_maintenanceId_fkey` FOREIGN KEY (`maintenanceId`) REFERENCES `MaintenanceRequest`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
